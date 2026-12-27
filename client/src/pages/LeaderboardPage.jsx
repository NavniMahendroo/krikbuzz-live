import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { EmptyState, ErrorState, LoadingSkeleton } from '../components/AsyncState.jsx'
import { useAuth } from '../context/authStore.js'
import { leaderboardApi, matchesApi } from '../lib/api.js'
import { navigate } from '../lib/router.js'

const LEADERBOARD_LIMIT = 50

function formatLeaderboardError(err) {
  const status = err?.status ?? 0
  if (status === 429) {
    const wait =
      Number.isFinite(err?.retryAfterSeconds) && err.retryAfterSeconds > 0
        ? ` Please wait about ${err.retryAfterSeconds} second${err.retryAfterSeconds === 1 ? '' : 's'}.`
        : ''
    return `${err?.message || 'Too many requests.'}${wait}`
  }
  if (status === 404) {
    return err?.message || 'The selected match could not be found.'
  }
  if (status === 401) {
    return err?.message || 'Please sign in as a fan to view your personal standing.'
  }
  if (status === 403) {
    return err?.message || 'Only fan accounts have leaderboard standings.'
  }
  return err?.message || 'Unable to load leaderboard data right now.'
}

function handleAuthLinkClick(event) {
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
  navigate('/auth')
}

function PersonalStandingSection({
  user,
  token,
  authLoading,
  scopeLabel,
  standing,
  status,
  isRefreshing,
  errorMessage,
  onRetry,
}) {
  if (authLoading) {
    return (
      <section className="card lb-card" aria-live="polite">
        <p className="state-body">Checking your account session…</p>
      </section>
    )
  }

  if (!user || !token) {
    return (
      <section className="card lb-card lb-callout" aria-label="Your standing">
        <div>
          <p className="page-kicker">Your Standing</p>
          <p className="state-body">
            Sign in as a fan to track your rank, points, and exact-hit prediction streaks.
          </p>
        </div>
        <a href="/auth" className="btn btn-primary btn-sm" onClick={handleAuthLinkClick}>
          Sign in
        </a>
      </section>
    )
  }

  if (user.role !== 'fan') {
    return (
      <section className="card lb-card" aria-label="Your standing">
        <p className="page-kicker">Your Standing</p>
        <p className="alert alert-info">
          The leaderboard ranks fan accounts only. Your account ({user.role}) is excluded from
          rankings and personal standing stats.
        </p>
      </section>
    )
  }

  const isBusy = status === 'loading' || status === 'idle' || isRefreshing

  if (status === 'loading' || status === 'idle') {
    return (
      <section className="card lb-card" aria-live="polite" aria-busy="true">
        <div className="analytics-card-header">
          <p className="page-kicker">Your Standing · {scopeLabel}</p>
          <button type="button" className="btn btn-sm" disabled aria-busy="true">
            Refreshing…
          </button>
        </div>
        <p className="state-body">Loading your standing…</p>
      </section>
    )
  }

  if (status === 'error') {
    return (
      <section className="card lb-card" aria-label="Your standing">
        <div className="analytics-card-header">
          <p className="page-kicker">Your Standing · {scopeLabel}</p>
          <button
            type="button"
            className="btn btn-sm"
            onClick={onRetry}
            disabled={isBusy}
            aria-busy={isBusy}
          >
            {isBusy ? 'Refreshing…' : 'Refresh'}
          </button>
        </div>
        <div className="alert alert-error" role="alert">
          <p>{errorMessage}</p>
          <button
            type="button"
            className="btn btn-sm admin-refresh-btn"
            onClick={onRetry}
            disabled={isBusy}
          >
            Retry
          </button>
        </div>
      </section>
    )
  }

  if (!standing) return null

  const isRanked = Number.isInteger(standing.rank) && standing.rank > 0

  return (
    <section className="card lb-card" aria-label="Your standing" aria-busy={isRefreshing}>
      <div className="analytics-card-header">
        <div>
          <p className="page-kicker">Your Standing · {scopeLabel}</p>
          <h2 className="analytics-card-title">
            {isRanked ? `Rank #${standing.rank}` : 'Unranked yet'}
          </h2>
        </div>
        <div className="lb-card-actions">
          <span className={isRanked ? 'pill pill-completed' : 'pill pill-upcoming'}>
            {isRanked ? 'Ranked' : 'Needs 1 settled pick'}
          </span>
          <button
            type="button"
            className="btn btn-sm"
            onClick={onRetry}
            disabled={isBusy}
            aria-busy={isBusy}
          >
            {isBusy ? 'Refreshing…' : 'Refresh'}
          </button>
        </div>
      </div>

      {errorMessage ? (
        <div className="alert alert-error" role="alert">
          {errorMessage}
        </div>
      ) : null}

      {!isRanked ? (
        <p className="analytics-note">
          Submit a prediction and wait for the over to complete (6 legal balls) to enter the
          rankings.
        </p>
      ) : null}

      <dl className="pred-summary-grid">
        <div>
          <dt>Points</dt>
          <dd>{standing.totalPoints ?? 0}</dd>
        </div>
        <div>
          <dt>Settled</dt>
          <dd>{standing.settledCount ?? 0}</dd>
        </div>
        <div>
          <dt>Exact</dt>
          <dd>{standing.exactCount ?? 0}</dd>
        </div>
        <div>
          <dt>Adjacent</dt>
          <dd>{standing.adjacentCount ?? 0}</dd>
        </div>
        <div>
          <dt>Missed</dt>
          <dd>{standing.missCount ?? 0}</dd>
        </div>
        <div>
          <dt>Current Streak</dt>
          <dd>{standing.currentStreak ?? 0}</dd>
        </div>
        <div>
          <dt>Best Streak</dt>
          <dd>{standing.bestStreak ?? 0}</dd>
        </div>
        <div>
          <dt>Pending / Locked</dt>
          <dd>
            {standing.pendingCount ?? 0} / {standing.lockedCount ?? 0}
          </dd>
        </div>
      </dl>
    </section>
  )
}

export function LeaderboardPage() {
  const { user, token, loading: authLoading } = useAuth()
  const [matches, setMatches] = useState([])
  const [selectedMatchId, setSelectedMatchId] = useState('')
  const [publicByScope, setPublicByScope] = useState({})
  const [meByIdentity, setMeByIdentity] = useState({})
  const [publicErrors, setPublicErrors] = useState({})
  const [meErrors, setMeErrors] = useState({})
  const [publicRefreshing, setPublicRefreshing] = useState(null)
  const [meRefreshing, setMeRefreshing] = useState(null)

  const publicCacheRef = useRef({})
  const meCacheRef = useRef({})
  const publicReqIdRef = useRef(0)
  const meReqIdRef = useRef(0)
  const publicAbortRef = useRef(null)
  const meAbortRef = useRef(null)
  const mountedRef = useRef(true)

  const scopeKey = selectedMatchId || 'global'
  const fanIdentity =
    !authLoading && user?.role === 'fan' && token
      ? `${scopeKey}:${user.id}:${token}`
      : ''

  const cachedPublic = publicByScope[scopeKey] ?? null
  const currentPublicError = publicErrors[scopeKey] ?? ''
  const cachedMe = fanIdentity ? (meByIdentity[fanIdentity] ?? null) : null
  const currentMeError = fanIdentity ? (meErrors[fanIdentity] ?? '') : ''

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      publicAbortRef.current?.abort()
      meAbortRef.current?.abort()
    }
  }, [])

  // Load match list once for optional per-match filter dropdown
  useEffect(() => {
    const controller = new AbortController()
    let active = true

    matchesApi
      .list({ signal: controller.signal })
      .then((res) => {
        if (!active) return
        setMatches(Array.isArray(res?.matches) ? res.matches : [])
      })
      .catch(() => {
        // Overall leaderboard remains fully functional if match list fails
      })

    return () => {
      active = false
      controller.abort()
    }
  }, [])

  const runPublicFetch = useCallback((targetMatchId, targetScopeKey) => {
    publicAbortRef.current?.abort()
    const controller = new AbortController()
    const reqId = ++publicReqIdRef.current
    publicAbortRef.current = controller

    leaderboardApi
      .get({
        matchId: targetMatchId || null,
        limit: LEADERBOARD_LIMIT,
        signal: controller.signal,
      })
      .then((res) => {
        if (!mountedRef.current || publicReqIdRef.current !== reqId) return
        publicCacheRef.current[targetScopeKey] = res
        setPublicByScope((prev) => ({ ...prev, [targetScopeKey]: res }))
        setPublicErrors((prev) => {
          if (!prev[targetScopeKey]) return prev
          const next = { ...prev }
          delete next[targetScopeKey]
          return next
        })
      })
      .catch((err) => {
        if (
          !mountedRef.current ||
          err?.name === 'AbortError' ||
          publicReqIdRef.current !== reqId
        ) {
          return
        }
        setPublicErrors((prev) => ({ ...prev, [targetScopeKey]: formatLeaderboardError(err) }))
      })
      .finally(() => {
        if (publicReqIdRef.current === reqId) {
          publicAbortRef.current = null
        }
        if (mountedRef.current) {
          setPublicRefreshing((prev) => (prev?.id === reqId ? null : prev))
        }
      })

    return reqId
  }, [])

  const runMeFetch = useCallback((targetIdentity, targetToken, targetMatchId) => {
    meAbortRef.current?.abort()
    const controller = new AbortController()
    const reqId = ++meReqIdRef.current
    meAbortRef.current = controller

    leaderboardApi
      .me(targetToken, {
        matchId: targetMatchId || null,
        signal: controller.signal,
      })
      .then((res) => {
        if (!mountedRef.current || meReqIdRef.current !== reqId) return
        meCacheRef.current[targetIdentity] = res
        setMeByIdentity((prev) => ({ ...prev, [targetIdentity]: res }))
        setMeErrors((prev) => {
          if (!prev[targetIdentity]) return prev
          const next = { ...prev }
          delete next[targetIdentity]
          return next
        })
      })
      .catch((err) => {
        if (
          !mountedRef.current ||
          err?.name === 'AbortError' ||
          meReqIdRef.current !== reqId
        ) {
          return
        }
        setMeErrors((prev) => ({ ...prev, [targetIdentity]: formatLeaderboardError(err) }))
      })
      .finally(() => {
        if (meReqIdRef.current === reqId) {
          meAbortRef.current = null
        }
        if (mountedRef.current) {
          setMeRefreshing((prev) => (prev?.id === reqId ? null : prev))
        }
      })

    return reqId
  }, [])

  // Fetch public leaderboard only when the active scope is uncached;
  // cleanup also cancels any manual refresh started for the previous scope.
  useEffect(() => {
    if (!publicCacheRef.current[scopeKey]) {
      runPublicFetch(selectedMatchId, scopeKey)
    }

    return () => {
      publicReqIdRef.current += 1
      publicAbortRef.current?.abort()
      publicAbortRef.current = null
    }
  }, [selectedMatchId, scopeKey, runPublicFetch])

  // Fetch personal standing ONLY for an authenticated fan when uncached;
  // cleanup also cancels any manual refresh on scope/auth change or unmount.
  useEffect(() => {
    if (!fanIdentity || !token) return undefined
    if (!meCacheRef.current[fanIdentity]) {
      runMeFetch(fanIdentity, token, selectedMatchId)
    }

    return () => {
      meReqIdRef.current += 1
      meAbortRef.current?.abort()
      meAbortRef.current = null
    }
  }, [fanIdentity, selectedMatchId, token, runMeFetch])

  const selectedMatch = useMemo(
    () => matches.find((m) => m.id === selectedMatchId) ?? null,
    [matches, selectedMatchId],
  )
  const scopeLabel = selectedMatch
    ? `${selectedMatch.teamA?.short || 'A'} vs ${selectedMatch.teamB?.short || 'B'}`
    : 'Overall'

  const effectivePublicStatus = cachedPublic
    ? 'ready'
    : currentPublicError
      ? 'error'
      : 'loading'
  const effectiveMeStatus = !fanIdentity
    ? 'idle'
    : cachedMe
      ? 'ready'
      : currentMeError
        ? 'error'
        : 'loading'

  const entries = Array.isArray(cachedPublic?.entries) ? cachedPublic.entries : []
  const totalEntries = Number.isInteger(cachedPublic?.totalEntries)
    ? cachedPublic.totalEntries
    : entries.length

  const isPublicRefreshing = publicRefreshing?.scopeKey === scopeKey
  const isMeRefreshing = Boolean(fanIdentity && meRefreshing?.identity === fanIdentity)
  const isPublicBusy = effectivePublicStatus === 'loading' || isPublicRefreshing

  const handleScopeChange = (nextMatchId) => {
    setSelectedMatchId(nextMatchId)
  }

  const refreshPublic = useCallback(() => {
    setPublicErrors((prev) => {
      if (!prev[scopeKey]) return prev
      const next = { ...prev }
      delete next[scopeKey]
      return next
    })
    const reqId = runPublicFetch(selectedMatchId, scopeKey)
    setPublicRefreshing({ id: reqId, scopeKey })
  }, [runPublicFetch, scopeKey, selectedMatchId])

  const refreshMe = useCallback(() => {
    if (!fanIdentity || !token) return
    setMeErrors((prev) => {
      if (!prev[fanIdentity]) return prev
      const next = { ...prev }
      delete next[fanIdentity]
      return next
    })
    const reqId = runMeFetch(fanIdentity, token, selectedMatchId)
    setMeRefreshing({ id: reqId, identity: fanIdentity })
  }, [fanIdentity, runMeFetch, selectedMatchId, token])

  const methodology = cachedPublic?.methodology

  return (
    <section className="lb-page">
      <header className="page-header">
        <p className="page-kicker">Prediction Standings</p>
        <h1 className="page-title">Leaderboard</h1>
        <p className="page-subtitle">
          Public rankings for fan accounts with at least one settled over-run prediction.
          Simulated demo matches are clearly identified.
        </p>
      </header>

      <div className="card lb-toolbar">
        <div className="field lb-filter-field">
          <label htmlFor="lb-scope-select">Leaderboard scope</label>
          <select
            id="lb-scope-select"
            value={selectedMatchId}
            onChange={(e) => handleScopeChange(e.target.value)}
          >
            <option value="">Overall (all matches)</option>
            {matches.map((m) => (
              <option key={m.id} value={m.id}>
                {m.title}
                {m.isSimulated ? ' (Simulated)' : ''}
              </option>
            ))}
          </select>
        </div>

        <div className="lb-toolbar-actions">
          <span className="pill pill-role">{scopeLabel}</span>
        </div>
      </div>

      <PersonalStandingSection
        user={user}
        token={token}
        authLoading={authLoading}
        scopeLabel={scopeLabel}
        standing={cachedMe}
        status={effectiveMeStatus}
        isRefreshing={isMeRefreshing}
        errorMessage={currentMeError}
        onRetry={refreshMe}
      />

      <section
        className="card lb-card"
        aria-label={`${scopeLabel} leaderboard rankings`}
        aria-busy={isPublicBusy}
      >
        <div className="analytics-card-header">
          <div>
            <p className="page-kicker">{selectedMatch ? 'Match Rankings' : 'Global Rankings'}</p>
            <h2 className="analytics-card-title">
              {selectedMatch ? selectedMatch.title : 'Overall Fan Standings'}
            </h2>
          </div>
          <div className="lb-card-actions">
            {effectivePublicStatus === 'ready' ? (
              <span className="section-count">
                {entries.length === totalEntries
                  ? `${totalEntries} ${totalEntries === 1 ? 'fan' : 'fans'}`
                  : `Top ${entries.length} of ${totalEntries}`}
              </span>
            ) : null}
            <button
              type="button"
              className="btn btn-sm"
              onClick={refreshPublic}
              disabled={isPublicBusy}
              aria-busy={isPublicBusy}
            >
              {isPublicBusy ? 'Refreshing…' : 'Refresh'}
            </button>
          </div>
        </div>

        {currentPublicError && cachedPublic ? (
          <div className="alert alert-error" role="alert">
            {currentPublicError}
          </div>
        ) : null}

        {effectivePublicStatus === 'loading' ? (
          <LoadingSkeleton count={2} label="Loading leaderboard rankings" />
        ) : null}

        {effectivePublicStatus === 'error' ? (
          <ErrorState
            title="Could not load leaderboard"
            message={currentPublicError}
            onRetry={refreshPublic}
          />
        ) : null}

        {effectivePublicStatus === 'ready' && entries.length === 0 ? (
          <EmptyState
            title="No ranked fans yet"
            body={
              selectedMatch
                ? 'No settled predictions have been scored for this match yet.'
                : 'Once fans have at least one settled over-run prediction, rankings will appear here.'
            }
          />
        ) : null}

        {effectivePublicStatus === 'ready' && entries.length > 0 ? (
          <>
            {/* Desktop / tablet table */}
            <div className="lb-table-wrap table-scroll">
              <table className="sc-table lb-table">
                <thead>
                  <tr>
                    <th scope="col" className="num">
                      Rank
                    </th>
                    <th scope="col">Fan</th>
                    <th scope="col" className="num">
                      Points
                    </th>
                    <th scope="col" className="num">
                      Settled
                    </th>
                    <th scope="col" className="num">
                      Exact
                    </th>
                    <th scope="col" className="num">
                      Adjacent
                    </th>
                    <th scope="col" className="num">
                      Missed
                    </th>
                    <th scope="col" className="num">
                      Best Streak
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {entries.map((entry) => {
                    const isSelf = Boolean(user?.role === 'fan' && entry.userId === user.id)
                    return (
                      <tr
                        key={`row-${entry.rank}-${entry.name}`}
                        className={isSelf ? 'lb-row-self' : undefined}
                      >
                        <td className="num sc-strong">#{entry.rank}</td>
                        <td>
                          <span className="lb-fan-cell">
                            <span className="sc-player-name">{entry.name}</span>
                            {isSelf ? <span className="pill pill-role">You</span> : null}
                          </span>
                        </td>
                        <td className="num sc-strong">{entry.totalPoints}</td>
                        <td className="num">{entry.settledCount}</td>
                        <td className="num">{entry.exactCount}</td>
                        <td className="num">{entry.adjacentCount}</td>
                        <td className="num">{entry.missCount}</td>
                        <td className="num">{entry.bestStreak}</td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>

            {/* Compact mobile cards */}
            <ol className="lb-mobile-list" aria-label="Leaderboard entries">
              {entries.map((entry) => {
                const isSelf = Boolean(user?.role === 'fan' && entry.userId === user.id)
                return (
                  <li
                    key={`card-${entry.rank}-${entry.name}`}
                    className={`lb-mobile-card${isSelf ? ' lb-row-self' : ''}`}
                  >
                    <div className="lb-mobile-top">
                      <span className="lb-mobile-rank">#{entry.rank}</span>
                      <span className="lb-fan-cell">
                        <span className="sc-player-name">{entry.name}</span>
                        {isSelf ? <span className="pill pill-role">You</span> : null}
                      </span>
                      <span className="lb-mobile-points">{entry.totalPoints} pts</span>
                    </div>
                    <dl className="lb-mobile-stats">
                      <div>
                        <dt>Settled</dt>
                        <dd>{entry.settledCount}</dd>
                      </div>
                      <div>
                        <dt>Exact</dt>
                        <dd>{entry.exactCount}</dd>
                      </div>
                      <div>
                        <dt>Adj</dt>
                        <dd>{entry.adjacentCount}</dd>
                      </div>
                      <div>
                        <dt>Miss</dt>
                        <dd>{entry.missCount}</dd>
                      </div>
                      <div>
                        <dt>Streak</dt>
                        <dd>{entry.bestStreak}</dd>
                      </div>
                    </dl>
                  </li>
                )
              })}
            </ol>
          </>
        ) : null}

        <p className="analytics-note lb-methodology">
          <strong>Scoring:</strong> Exact bucket (
          {Array.isArray(methodology?.buckets) ? methodology.buckets.join(', ') : '0-5, 6-10, 11+'}
          ) = {methodology?.points?.exact ?? 10} pts · Adjacent ={' '}
          {methodology?.points?.adjacent ?? 3} pts · Miss = {methodology?.points?.miss ?? 0}{' '}
          pts. Ranked by total points, then exact hits, then best exact-hit streak (with a
          deterministic tie-breaker).
        </p>
      </section>
    </section>
  )
}
