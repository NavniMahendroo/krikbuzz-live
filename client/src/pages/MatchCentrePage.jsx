import { useCallback, useEffect, useRef, useState } from 'react'
import { ErrorState, LoadingSkeleton } from '../components/AsyncState.jsx'
import { AdminControls } from '../components/match/AdminControls.jsx'
import { BallFeed } from '../components/match/BallFeed.jsx'
import { ScoreboardHero } from '../components/match/ScoreboardHero.jsx'
import { ScorecardTab } from '../components/match/ScorecardTab.jsx'
import { useAuth } from '../context/authStore.js'
import { useMatchStream } from '../hooks/useMatchStream.js'
import { matchesApi } from '../lib/api.js'
import { navigate } from '../lib/router.js'

const MAX_BALL_PAGES = 50
const BALL_PAGE_LIMIT = 200
const MAX_COMMENTARY_PAGES = 50
const COMMENTARY_PAGE_LIMIT = 100
const DETAIL_RETRY_DELAYS_MS = [500, 1500, 3000]

async function fetchAllBallsSince(matchId, startSince = 0, { signal } = {}) {
  const balls = []
  let since = Math.max(0, startSince)
  let hasMore = false
  let lastEventSeq = since

  for (let pageIndex = 0; pageIndex < MAX_BALL_PAGES; pageIndex += 1) {
    const page = await matchesApi.balls(matchId, {
      since,
      limit: BALL_PAGE_LIMIT,
      signal,
    })
    const batch = Array.isArray(page?.balls) ? page.balls : []
    balls.push(...batch)
    lastEventSeq = Number.isSafeInteger(page?.lastEventSeq) ? page.lastEventSeq : lastEventSeq
    hasMore = Boolean(page?.hasMore)

    if (!hasMore || batch.length === 0) break
    const nextSince = page?.nextSince
    if (!Number.isSafeInteger(nextSince) || nextSince <= since) {
      break
    }
    since = nextSince
  }

  return { balls, hasMore, lastEventSeq }
}

async function fetchAllCommentarySince(matchId, startSinceSeq = 0, { signal } = {}) {
  const items = []
  let sinceSeq = Math.max(0, startSinceSeq)

  for (let pageIndex = 0; pageIndex < MAX_COMMENTARY_PAGES; pageIndex += 1) {
    const page = await matchesApi.commentary(matchId, {
      sinceSeq,
      limit: COMMENTARY_PAGE_LIMIT,
      signal,
    })
    const batch = Array.isArray(page?.items) ? page.items : []
    items.push(...batch)
    if (!page?.hasMore || batch.length === 0) break
    const nextSince = page?.nextSinceSeq
    if (!Number.isSafeInteger(nextSince) || nextSince <= sinceSeq) break
    sinceSeq = nextSince
  }

  return items
}

function mergeBalls(map, incoming) {
  let changed = false
  for (const ball of incoming) {
    if (!ball || !Number.isSafeInteger(ball.seq)) continue
    if (!map.has(ball.seq)) {
      changed = true
    }
    map.set(ball.seq, ball)
  }
  return changed
}

function mergeAiCommentary(prevMap, items) {
  let changed = false
  const next = new Map(prevMap)
  for (const item of items) {
    if (!item || !item.aiCommentary || item.deliveryId == null) continue
    const existing = next.get(item.deliveryId)
    // Never overwrite ready AI commentary with non-ready status
    if (existing?.status === 'ready' && item.aiCommentary.status !== 'ready') continue
    next.set(item.deliveryId, item.aiCommentary)
    changed = true
  }
  return changed ? next : prevMap
}

function BackLink() {
  return (
    <a
      href="/"
      className="mc-back-link"
      onClick={(e) => {
        if (
          e.defaultPrevented ||
          e.button !== 0 ||
          e.metaKey ||
          e.ctrlKey ||
          e.shiftKey ||
          e.altKey
        ) {
          return
        }
        e.preventDefault()
        navigate('/')
      }}
    >
      ← Back to matches
    </a>
  )
}

export function MatchCentrePage({ matchId }) {
  const { user, token } = useAuth()
  const [status, setStatus] = useState('loading')
  const [errorInfo, setErrorInfo] = useState({ status: 0, message: '' })
  const [reloadToken, setReloadToken] = useState(0)

  const [match, setMatch] = useState(null)
  const [players, setPlayers] = useState([])
  const [scoreboard, setScoreboard] = useState(null)
  const [balls, setBalls] = useState([])
  const [hasMoreHistory, setHasMoreHistory] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [aiCommentary, setAiCommentary] = useState(() => new Map())
  const [activeTab, setActiveTab] = useState('feed')
  const [streamInitialSince, setStreamInitialSince] = useState(null)

  const ballsMapRef = useRef(new Map())
  const refreshTimerRef = useRef(null)
  const refreshAbortRef = useRef(null)
  const refreshAttemptRef = useRef(0)
  const mountedRef = useRef(true)

  const clearRefreshTimer = useCallback(() => {
    if (refreshTimerRef.current !== null) {
      window.clearTimeout(refreshTimerRef.current)
      refreshTimerRef.current = null
    }
  }, [])

  useEffect(() => {
    mountedRef.current = true
    refreshAttemptRef.current = 0
    return () => {
      mountedRef.current = false
      clearRefreshTimer()
      refreshAttemptRef.current = 0
      refreshAbortRef.current?.abort()
    }
  }, [matchId, clearRefreshTimer])

  const applyBallList = useCallback((incoming, { replace = false } = {}) => {
    if (replace) {
      ballsMapRef.current = new Map()
    }
    mergeBalls(ballsMapRef.current, incoming)
    const sorted = [...ballsMapRef.current.values()].sort((a, b) => a.seq - b.seq)
    setBalls(sorted)
  }, [])

  const refreshDetail = useCallback(async () => {
    refreshAbortRef.current?.abort()
    const controller = new AbortController()
    refreshAbortRef.current = controller
    try {
      const detail = await matchesApi.detail(matchId, { signal: controller.signal })
      if (!mountedRef.current || refreshAbortRef.current !== controller) {
        return { ok: false, aborted: true, permanent: false }
      }
      if (detail?.match) setMatch(detail.match)
      if (Array.isArray(detail?.players)) setPlayers(detail.players)
      if (detail?.scoreboard) setScoreboard(detail.scoreboard)
      return { ok: true, aborted: false, permanent: false, detail }
    } catch (err) {
      if (err?.name === 'AbortError' || refreshAbortRef.current !== controller) {
        return { ok: false, aborted: true, permanent: false }
      }
      const permanent = err?.status === 401 || err?.status === 403 || err?.status === 404
      return { ok: false, aborted: false, permanent }
    } finally {
      if (refreshAbortRef.current === controller) {
        refreshAbortRef.current = null
      }
    }
  }, [matchId])

  const scheduleDetailRefresh = useCallback(() => {
    if (!mountedRef.current || refreshTimerRef.current !== null) return

    const runRefresh = async () => {
      refreshTimerRef.current = null
      if (!mountedRef.current) return

      const outcome = await refreshDetail()
      if (!mountedRef.current || outcome.aborted) return

      if (outcome.ok || outcome.permanent) {
        refreshAttemptRef.current = 0
        return
      }

      if (refreshAttemptRef.current < DETAIL_RETRY_DELAYS_MS.length) {
        const delayMs = DETAIL_RETRY_DELAYS_MS[refreshAttemptRef.current]
        refreshAttemptRef.current += 1
        refreshTimerRef.current = window.setTimeout(runRefresh, delayMs)
      } else {
        refreshAttemptRef.current = 0
      }
    }

    refreshTimerRef.current = window.setTimeout(runRefresh, 150)
  }, [refreshDetail])

  // Initial load for matchId / retry
  useEffect(() => {
    const controller = new AbortController()
    let active = true
    ballsMapRef.current = new Map()

    async function load() {
      try {
        const detail = await matchesApi.detail(matchId, { signal: controller.signal })
        if (!active) return

        const ballResult = await fetchAllBallsSince(matchId, 0, { signal: controller.signal })
        if (!active) return

        setMatch(detail.match)
        setPlayers(Array.isArray(detail.players) ? detail.players : [])
        setScoreboard(detail.scoreboard)
        applyBallList(ballResult.balls, { replace: true })
        setHasMoreHistory(ballResult.hasMore)
        setStreamInitialSince(
          Number.isSafeInteger(detail.match?.lastEventSeq) ? detail.match.lastEventSeq : 0,
        )
        setStatus('ready')

        // Best-effort commentary fetch; failures never block scoreboard or ball feed
        try {
          const commentaryItems = await fetchAllCommentarySince(matchId, 0, {
            signal: controller.signal,
          })
          if (active && commentaryItems.length > 0) {
            setAiCommentary((prev) => mergeAiCommentary(prev, commentaryItems))
          }
        } catch {
          // Ignore commentary fetch failure cleanly
        }
      } catch (err) {
        if (!active || err?.name === 'AbortError') return
        setErrorInfo({
          status: err?.status ?? 0,
          message: err?.message || 'Unable to load match details.',
        })
        setStatus('error')
      }
    }

    load()

    return () => {
      active = false
      controller.abort()
    }
  }, [matchId, reloadToken, applyBallList])

  const handleStreamEvent = useCallback(
    (frame) => {
      if (!frame || frame.matchId !== matchId) return
      if (frame.eventType === 'ball' && frame.payload?.delivery) {
        applyBallList([frame.payload.delivery])
        if (frame.payload.inningsSummary) {
          const summary = frame.payload.inningsSummary
          setScoreboard((prev) => {
            if (!prev || !Array.isArray(prev.innings)) return prev
            return {
              ...prev,
              innings: prev.innings.map((inn) =>
                inn.inningsNumber === summary.inningsNumber ? { ...inn, ...summary } : inn,
              ),
            }
          })
        }
        scheduleDetailRefresh()
        return
      }
      if (
        frame.eventType === 'match_started' ||
        frame.eventType === 'innings_change' ||
        frame.eventType === 'match_completed'
      ) {
        scheduleDetailRefresh()
      }
    },
    [matchId, applyBallList, scheduleDetailRefresh],
  )

  const handleCommentaryFrame = useCallback(
    (frame) => {
      if (!frame || frame.matchId !== matchId || frame.deliveryId == null) return
      setAiCommentary((prev) => {
        const existing = prev.get(frame.deliveryId)
        if (existing?.status === 'ready' && frame.status !== 'ready') return prev
        const next = new Map(prev)
        next.set(frame.deliveryId, {
          status: frame.status,
          text: frame.text ?? null,
          model: frame.model ?? null,
          updatedAt: frame.updatedAt ?? null,
        })
        return next
      })
    },
    [matchId],
  )

  const handleResync = useCallback(async () => {
    const detail = await matchesApi.detail(matchId)
    const ballResult = await fetchAllBallsSince(matchId, 0)
    if (!mountedRef.current) return detail.match?.lastEventSeq ?? 0
    clearRefreshTimer()
    refreshAttemptRef.current = 0
    setMatch(detail.match)
    setPlayers(Array.isArray(detail.players) ? detail.players : [])
    setScoreboard(detail.scoreboard)
    applyBallList(ballResult.balls, { replace: true })
    setHasMoreHistory(ballResult.hasMore)

    try {
      const commentaryItems = await fetchAllCommentarySince(matchId, 0)
      if (mountedRef.current && commentaryItems.length > 0) {
        setAiCommentary((prev) => mergeAiCommentary(prev, commentaryItems))
      }
    } catch {
      // Ignore commentary refresh failure
    }

    return Number.isSafeInteger(detail.match?.lastEventSeq) ? detail.match.lastEventSeq : 0
  }, [matchId, applyBallList, clearRefreshTimer])

  const stream = useMatchStream({
    matchId,
    enabled: status === 'ready' && streamInitialSince !== null,
    initialSince: streamInitialSince ?? 0,
    token,
    onEvent: handleStreamEvent,
    onCommentary: handleCommentaryFrame,
    onResync: handleResync,
  })

  const handleRetry = useCallback(() => {
    setStatus('loading')
    setErrorInfo({ status: 0, message: '' })
    setStreamInitialSince(null)
    setAiCommentary(new Map())
    setReloadToken((n) => n + 1)
  }, [])

  const handleLoadMoreBalls = useCallback(async () => {
    if (loadingMore) return
    setLoadingMore(true)
    try {
      const currentList = [...ballsMapRef.current.values()].sort((a, b) => a.seq - b.seq)
      const since = currentList.length > 0 ? currentList[currentList.length - 1].seq : 0
      const res = await fetchAllBallsSince(matchId, since)
      if (!mountedRef.current) return
      applyBallList(res.balls)
      setHasMoreHistory(res.hasMore)
    } catch {
      // Leave existing feed intact on transient error
    } finally {
      if (mountedRef.current) setLoadingMore(false)
    }
  }, [loadingMore, matchId, applyBallList])

  const handleAdminUpdated = useCallback(
    (res) => {
      if (res?.match) setMatch(res.match)
      if (res?.scoreboard) setScoreboard(res.scoreboard)
      if (res?.delivery) applyBallList([res.delivery])
    },
    [applyBallList],
  )

  const handleAdminRefresh = useCallback(() => {
    handleResync().catch(() => {
      // Ignore transient refresh failure; user can retry
    })
  }, [handleResync])

  if (status === 'loading') {
    return (
      <section>
        <BackLink />
        <LoadingSkeleton count={2} label="Loading match centre" />
      </section>
    )
  }

  if (status === 'error') {
    const isNotFound = errorInfo.status === 404
    return (
      <section>
        <BackLink />
        <ErrorState
          title={isNotFound ? 'Match not found' : 'Could not load match'}
          message={
            isNotFound
              ? `No match with ID "${matchId}" exists.`
              : errorInfo.message
          }
          onRetry={isNotFound ? undefined : handleRetry}
        />
      </section>
    )
  }

  if (!match) return null

  return (
    <section className="mc-page">
      <BackLink />

      <ScoreboardHero
        match={match}
        scoreboard={scoreboard}
        streamStatus={stream.status}
        streamMessage={stream.message}
      />

      {user?.role === 'admin' && token ? (
        <AdminControls
          match={match}
          scoreboard={scoreboard}
          token={token}
          onUpdated={handleAdminUpdated}
          onRefresh={handleAdminRefresh}
        />
      ) : null}

      <div className="mc-tabs" role="tablist" aria-label="Match centre views">
        <button
          type="button"
          role="tab"
          id="mc-tab-feed"
          aria-selected={activeTab === 'feed'}
          aria-controls="mc-panel-feed"
          className={`mc-tab-btn${activeTab === 'feed' ? ' active' : ''}`}
          onClick={() => setActiveTab('feed')}
        >
          Ball-by-ball
        </button>
        <button
          type="button"
          role="tab"
          id="mc-tab-scorecard"
          aria-selected={activeTab === 'scorecard'}
          aria-controls="mc-panel-scorecard"
          className={`mc-tab-btn${activeTab === 'scorecard' ? ' active' : ''}`}
          onClick={() => setActiveTab('scorecard')}
        >
          Scorecard
        </button>
      </div>

      {activeTab === 'feed' ? (
        <div id="mc-panel-feed" role="tabpanel" aria-labelledby="mc-tab-feed">
          <BallFeed
            balls={balls}
            aiCommentaryByDeliveryId={aiCommentary}
            matchStatus={match.status}
            hasMoreHistory={hasMoreHistory}
            loadingMore={loadingMore}
            onLoadMore={handleLoadMoreBalls}
          />
        </div>
      ) : (
        <div id="mc-panel-scorecard" role="tabpanel" aria-labelledby="mc-tab-scorecard">
          <ScorecardTab match={match} scoreboard={scoreboard} players={players} />
        </div>
      )}
    </section>
  )
}
