import { useCallback, useEffect, useRef, useState } from 'react'
import { ErrorState, LoadingSkeleton } from '../components/AsyncState.jsx'
import { AdminControls } from '../components/match/AdminControls.jsx'
import { AnalyticsTab } from '../components/match/AnalyticsTab.jsx'
import { AskMatchPanel } from '../components/match/AskMatchPanel.jsx'
import { BallFeed } from '../components/match/BallFeed.jsx'
import { ChatPanel } from '../components/match/ChatPanel.jsx'
import { PredictionsPanel } from '../components/match/PredictionsPanel.jsx'
import { ScoreboardHero } from '../components/match/ScoreboardHero.jsx'
import { ScorecardTab } from '../components/match/ScorecardTab.jsx'
import { useAuth } from '../context/authStore.js'
import { useMatchStream } from '../hooks/useMatchStream.js'
import { useNetworkAndPwa } from '../hooks/usePwaInstall.js'
import { matchesApi } from '../lib/api.js'
import {
  loadOfflineScorecard,
  saveOfflineScorecard,
} from '../lib/offlineScorecardStore.js'
import { navigate } from '../lib/router.js'

const MAX_BALL_PAGES = 50
const BALL_PAGE_LIMIT = 200
const MAX_COMMENTARY_PAGES = 50
const COMMENTARY_PAGE_LIMIT = 100
const CHAT_PAGE_LIMIT = 50
const DETAIL_RETRY_DELAYS_MS = [500, 1500, 3000]
const MATCH_TABS = ['feed', 'scorecard', 'analytics', 'predictions', 'chat', 'ask']

function mergeChatMessages(prevList, incoming, { deletedIds = null } = {}) {
  const map = new Map()
  for (const msg of Array.isArray(prevList) ? prevList : []) {
    if (msg && msg.id != null) map.set(msg.id, msg)
  }
  for (const msg of Array.isArray(incoming) ? incoming : []) {
    if (!msg || msg.id == null) continue
    const existing = map.get(msg.id)
    if (existing?.status === 'deleted') continue
    if (deletedIds?.has(msg.id)) {
      map.set(msg.id, { ...msg, text: '', status: 'deleted' })
      continue
    }
    map.set(msg.id, msg)
  }
  return [...map.values()].sort((a, b) => a.id - b.id)
}

async function fetchAllBallsSince(matchId, startSince = 0, { signal } = {}) {
  const balls = []
  let since = Math.max(0, startSince)
  let hasMore = false
  let lastEventSeq = since

  for (let pageIndex = 0; pageIndex < MAX_BALL_PAGES; pageIndex += 1) {
    const page = await matchesApi.balls(matchId, {
      since,
      limit: BALL_PAGE_LIMIT,
      currentCycle: true,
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

function momentumPointKey(pt) {
  return `${pt.inningsNumber}-${pt.overNumber}`
}

function mergeMomentumPoints(basePoints, overlayPoints) {
  const map = new Map()
  for (const pt of Array.isArray(basePoints) ? basePoints : []) {
    if (!pt || !Number.isInteger(pt.inningsNumber) || !Number.isInteger(pt.overNumber)) continue
    map.set(momentumPointKey(pt), pt)
  }
  for (const pt of Array.isArray(overlayPoints) ? overlayPoints : []) {
    if (!pt || !Number.isInteger(pt.inningsNumber) || !Number.isInteger(pt.overNumber)) continue
    map.set(momentumPointKey(pt), pt)
  }
  return [...map.values()].sort((a, b) => {
    if (a.inningsNumber !== b.inningsNumber) return a.inningsNumber - b.inningsNumber
    return a.overNumber - b.overNumber
  })
}

function resolveInningsDivider(points, preferredDivider = null) {
  if (preferredDivider) return preferredDivider
  if (!Array.isArray(points) || points.length < 2) return null
  const firstInn2Idx = points.findIndex((pt) => pt.inningsNumber === 2)
  return firstInn2Idx > 0 ? points[firstInn2Idx - 1].label : null
}

function getInitialTabFromLocation() {
  if (typeof window === 'undefined') return 'feed'
  try {
    const requested = new URLSearchParams(window.location.search).get('tab')
    if (requested && MATCH_TABS.includes(requested)) return requested
  } catch {
    // Ignore malformed query string
  }
  return 'feed'
}

function BackLink() {
  return (
    <a
      href="/matches"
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
        navigate('/matches')
      }}
    >
      ← Back to matches
    </a>
  )
}

function formatSyncTimestamp(isoString) {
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

export function MatchCentrePage({ matchId }) {
  const { user, token, loading: authLoading } = useAuth()
  const { isOnline } = useNetworkAndPwa()
  const [status, setStatus] = useState('loading')
  const [errorInfo, setErrorInfo] = useState({ status: 0, message: '' })
  const [reloadToken, setReloadToken] = useState(0)

  const [match, setMatch] = useState(null)
  const [players, setPlayers] = useState([])
  const [scoreboard, setScoreboard] = useState(null)
  const [isOfflineSnapshot, setIsOfflineSnapshot] = useState(false)
  const [lastSyncedAt, setLastSyncedAt] = useState(null)
  const [syncError, setSyncError] = useState('')
  const [syncingSnapshot, setSyncingSnapshot] = useState(false)
  const [summariesByInnings, setSummariesByInnings] = useState({})
  const [balls, setBalls] = useState([])
  const [hasMoreHistory, setHasMoreHistory] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [aiCommentary, setAiCommentary] = useState(() => new Map())
  const [analytics, setAnalytics] = useState(null)
  const [analyticsStatus, setAnalyticsStatus] = useState('idle')
  const [analyticsError, setAnalyticsError] = useState('')
  const predictionsIdentity = `${matchId}:${user?.id ?? 'anon'}:${user?.role ?? 'none'}:${token ?? ''}`
  const [predictionsState, setPredictionsState] = useState({
    identity: predictionsIdentity,
    data: null,
    status: 'idle',
    error: '',
  })
  const [predictionsRefreshing, setPredictionsRefreshing] = useState(false)
  const isPredictionsStateCurrent = predictionsState.identity === predictionsIdentity
  const predictionsData = isPredictionsStateCurrent ? predictionsState.data : null
  const predictionsStatus = isPredictionsStateCurrent ? predictionsState.status : 'idle'
  const predictionsError = isPredictionsStateCurrent ? predictionsState.error : ''

  const [chatMessages, setChatMessages] = useState([])
  const [chatHasMoreOlder, setChatHasMoreOlder] = useState(false)
  const [chatLoadingOlder, setChatLoadingOlder] = useState(false)
  const [chatStatus, setChatStatus] = useState('idle')
  const [chatError, setChatError] = useState('')
  const [chatRefreshing, setChatRefreshing] = useState(false)

  const [activeTab, setActiveTab] = useState(getInitialTabFromLocation)
  const [streamInitialSince, setStreamInitialSince] = useState(null)

  const ballsMapRef = useRef(new Map())
  const refreshTimerRef = useRef(null)
  const refreshAbortRef = useRef(null)
  const refreshAttemptRef = useRef(0)
  const analyticsAbortRef = useRef(null)
  const analyticsInFlightRef = useRef(false)
  const analyticsSeqRef = useRef(-1)
  const hasFullAnalyticsHistoryRef = useRef(false)
  const predictionsAbortRef = useRef(null)
  const predictionsInFlightRef = useRef(false)
  const hasLoadedPredictionsRef = useRef(false)
  const chatAbortRef = useRef(null)
  const chatInFlightRef = useRef(false)
  const hasLoadedChatRef = useRef(false)
  const chatLastIdRef = useRef(0)
  const deletedChatIdsRef = useRef(new Set())
  const tabRefs = useRef({})
  const activeTabRef = useRef(activeTab)
  const authContextRef = useRef({
    identity: predictionsIdentity,
    userId: user?.id ?? null,
    role: user?.role ?? null,
    token: token ?? null,
  })
  const mountedRef = useRef(true)
  const autoSyncedForOnlineRef = useRef(false)
  const snapshotContextRef = useRef({
    match: null,
    players: [],
    scoreboard: null,
    summaries: {},
    lastSyncedAt: null,
  })

  useEffect(() => {
    snapshotContextRef.current = {
      match,
      players,
      scoreboard,
      summaries: summariesByInnings,
      lastSyncedAt,
    }
  }, [match, players, scoreboard, summariesByInnings, lastSyncedAt])

  useEffect(() => {
    activeTabRef.current = activeTab
  }, [activeTab])

  useEffect(() => {
    authContextRef.current = {
      identity: predictionsIdentity,
      userId: user?.id ?? null,
      role: user?.role ?? null,
      token: token ?? null,
    }
  }, [predictionsIdentity, user?.id, user?.role, token])

  const clearRefreshTimer = useCallback(() => {
    if (refreshTimerRef.current !== null) {
      window.clearTimeout(refreshTimerRef.current)
      refreshTimerRef.current = null
    }
  }, [])

  useEffect(() => {
    mountedRef.current = true
    refreshAttemptRef.current = 0
    analyticsSeqRef.current = -1
    hasFullAnalyticsHistoryRef.current = false
    hasLoadedPredictionsRef.current = false
    hasLoadedChatRef.current = false
    chatLastIdRef.current = 0
    deletedChatIdsRef.current = new Set()
    return () => {
      mountedRef.current = false
      clearRefreshTimer()
      refreshAttemptRef.current = 0
      refreshAbortRef.current?.abort()
      analyticsAbortRef.current?.abort()
      analyticsInFlightRef.current = false
      predictionsAbortRef.current?.abort()
      predictionsInFlightRef.current = false
      chatAbortRef.current?.abort()
      chatInFlightRef.current = false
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
      const syncedAt = new Date().toISOString()
      if (detail?.match) setMatch(detail.match)
      if (Array.isArray(detail?.players)) setPlayers(detail.players)
      if (detail?.scoreboard) setScoreboard(detail.scoreboard)
      setIsOfflineSnapshot(false)
      setLastSyncedAt(syncedAt)
      setSyncError('')
      saveOfflineScorecard(matchId, {
        match: detail?.match,
        scoreboard: detail?.scoreboard,
        players: detail?.players,
        summaries: snapshotContextRef.current.summaries,
        syncedAt,
      }).catch(() => {})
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

  const loadAnalytics = useCallback(
    async ({ supersede = false, silent = false, signal: outerSignal } = {}) => {
      if (outerSignal?.aborted) return
      if (analyticsInFlightRef.current && !supersede) return
      analyticsAbortRef.current?.abort()
      const controller = new AbortController()
      analyticsAbortRef.current = controller
      analyticsInFlightRef.current = true

      const onOuterAbort = () => controller.abort()
      if (outerSignal) {
        outerSignal.addEventListener('abort', onOuterAbort, { once: true })
      }

      if (!silent) {
        setAnalyticsStatus((prev) => (prev === 'ready' ? prev : 'loading'))
        setAnalyticsError('')
      }

      try {
        const data = await matchesApi.analytics(matchId, { signal: controller.signal })
        if (
          !mountedRef.current ||
          outerSignal?.aborted ||
          analyticsAbortRef.current !== controller
        ) {
          return
        }

        const incomingSeq = Number.isSafeInteger(data?.lastEventSeq) ? data.lastEventSeq : -1
        const isOlderThanCurrent = incomingSeq >= 0 && incomingSeq < analyticsSeqRef.current

        if (isOlderThanCurrent) {
          // Never roll back analyticsSeqRef or newer WS winProbability.
          // If full HTTP history has not loaded yet, hydrate historical momentum points
          // underneath the newer WS point(s) and keep the newer WS current state.
          if (hasFullAnalyticsHistoryRef.current) {
            return
          }
          hasFullAnalyticsHistoryRef.current = true
          setAnalytics((prev) => {
            const mergedPoints = mergeMomentumPoints(
              data?.momentum?.points,
              prev?.momentum?.points,
            )
            const inningsDividerAfter = resolveInningsDivider(
              mergedPoints,
              prev?.momentum?.inningsDividerAfter ?? data?.momentum?.inningsDividerAfter ?? null,
            )
            if (!prev) {
              return {
                ...data,
                momentum: {
                  ...data?.momentum,
                  inningsDividerAfter,
                  points: mergedPoints,
                },
              }
            }
            return {
              ...prev,
              momentum: {
                ...data?.momentum,
                ...prev.momentum,
                inningsDividerAfter,
                points: mergedPoints,
              },
            }
          })
          setAnalyticsStatus('ready')
          setAnalyticsError('')
          return
        }

        // Equal or higher sequence: full HTTP snapshot is authoritative for this seq.
        if (incomingSeq >= 0) {
          analyticsSeqRef.current = incomingSeq
        }
        hasFullAnalyticsHistoryRef.current = true
        setAnalytics((prev) => {
          const points = mergeMomentumPoints(data?.momentum?.points, [])
          const inningsDividerAfter = resolveInningsDivider(
            points,
            data?.momentum?.inningsDividerAfter ?? prev?.momentum?.inningsDividerAfter ?? null,
          )
          return {
            ...data,
            momentum: {
              ...data?.momentum,
              inningsDividerAfter,
              points,
            },
          }
        })
        setAnalyticsStatus('ready')
        setAnalyticsError('')
      } catch (err) {
        if (
          !mountedRef.current ||
          outerSignal?.aborted ||
          err?.name === 'AbortError' ||
          analyticsAbortRef.current !== controller
        ) {
          return
        }
        if (!silent) {
          setAnalyticsError(err?.message || 'Unable to load match analytics.')
          setAnalyticsStatus((prev) => (prev === 'ready' ? prev : 'error'))
        }
      } finally {
        if (outerSignal) {
          outerSignal.removeEventListener('abort', onOuterAbort)
        }
        if (analyticsAbortRef.current === controller) {
          analyticsAbortRef.current = null
          analyticsInFlightRef.current = false
        }
      }
    },
    [matchId],
  )

  const loadPredictions = useCallback(
    async ({ supersede = false, silent = false, showManualError = false } = {}) => {
      const { identity: requestIdentity, role, token: activeToken } = authContextRef.current
      if (role !== 'fan' || !activeToken) return
      if (predictionsInFlightRef.current && !supersede) return

      predictionsAbortRef.current?.abort()
      const controller = new AbortController()
      predictionsAbortRef.current = controller
      predictionsInFlightRef.current = true
      if (!silent && !showManualError) {
        setPredictionsState((prev) => ({
          identity: requestIdentity,
          data: prev.identity === requestIdentity ? prev.data : null,
          status:
            prev.identity === requestIdentity && prev.status === 'ready' ? 'ready' : 'loading',
          error: '',
        }))
      }
      if (showManualError) {
        setPredictionsRefreshing(true)
        setPredictionsState((prev) =>
          prev.identity === requestIdentity ? { ...prev, error: '' } : prev,
        )
      }

      try {
        const data = await matchesApi.myPredictions(matchId, {
          token: activeToken,
          signal: controller.signal,
        })
        if (
          !mountedRef.current ||
          predictionsAbortRef.current !== controller ||
          authContextRef.current.identity !== requestIdentity
        ) {
          return
        }
        hasLoadedPredictionsRef.current = true
        setPredictionsState({
          identity: requestIdentity,
          data,
          status: 'ready',
          error: '',
        })
      } catch (err) {
        if (
          !mountedRef.current ||
          err?.name === 'AbortError' ||
          predictionsAbortRef.current !== controller ||
          authContextRef.current.identity !== requestIdentity
        ) {
          return
        }
        if (!silent || showManualError) {
          const message = err?.message || 'Unable to load your predictions.'
          setPredictionsState((prev) => {
            const isSame = prev.identity === requestIdentity
            const keepReady = isSame && prev.status === 'ready'
            return {
              identity: requestIdentity,
              data: isSame ? prev.data : null,
              status: keepReady ? 'ready' : 'error',
              error: message,
            }
          })
        }
      } finally {
        if (predictionsAbortRef.current === controller) {
          predictionsAbortRef.current = null
          predictionsInFlightRef.current = false
          if (mountedRef.current) {
            setPredictionsRefreshing(false)
          }
        }
      }
    },
    [matchId],
  )

  const loadChat = useCallback(
    async ({ supersede = false, silent = false, showManualError = false, afterId = null } = {}) => {
      if (chatInFlightRef.current && !supersede) return

      chatAbortRef.current?.abort()
      const controller = new AbortController()
      chatAbortRef.current = controller
      chatInFlightRef.current = true

      if (!silent && !showManualError) {
        setChatStatus((prev) => (prev === 'ready' ? prev : 'loading'))
        setChatError('')
      }
      if (showManualError) {
        setChatRefreshing(true)
        setChatError('')
      }

      try {
        if (afterId !== null) {
          const allMissed = []
          let cursor = afterId
          let pages = 0
          while (pages < 10) {
            const res = await matchesApi.chat(matchId, {
              limit: CHAT_PAGE_LIMIT,
              afterId: cursor,
              signal: controller.signal,
            })
            if (!mountedRef.current || chatAbortRef.current !== controller) return
            const batch = Array.isArray(res?.messages) ? res.messages : []
            allMissed.push(...batch)
            if (!res?.hasMore || batch.length === 0) break
            const nextCursor = batch[batch.length - 1].id
            if (!Number.isSafeInteger(nextCursor) || nextCursor <= cursor) break
            cursor = nextCursor
            pages += 1
          }
          if (allMissed.length > 0) {
            const maxId = allMissed[allMissed.length - 1].id
            if (Number.isSafeInteger(maxId) && maxId > chatLastIdRef.current) {
              chatLastIdRef.current = maxId
            }
          }
          hasLoadedChatRef.current = true
          setChatMessages((prev) =>
            mergeChatMessages(prev, allMissed, { deletedIds: deletedChatIdsRef.current }),
          )
        } else {
          const res = await matchesApi.chat(matchId, {
            limit: CHAT_PAGE_LIMIT,
            afterId: null,
            signal: controller.signal,
          })
          if (!mountedRef.current || chatAbortRef.current !== controller) return
          const incoming = Array.isArray(res?.messages) ? res.messages : []
          if (incoming.length > 0) {
            const maxId = incoming[incoming.length - 1].id
            if (Number.isSafeInteger(maxId) && maxId > chatLastIdRef.current) {
              chatLastIdRef.current = maxId
            }
          }
          hasLoadedChatRef.current = true
          setChatMessages(
            mergeChatMessages([], incoming, { deletedIds: deletedChatIdsRef.current }),
          )
          setChatHasMoreOlder(Boolean(res?.hasMore))
        }
        setChatStatus('ready')
        setChatError('')
      } catch (err) {
        if (!mountedRef.current || err?.name === 'AbortError' || chatAbortRef.current !== controller) {
          return
        }
        if (!silent || showManualError) {
          setChatError(err?.message || 'Unable to load chat messages.')
          setChatStatus((prev) => (prev === 'ready' ? prev : 'error'))
        }
      } finally {
        if (chatAbortRef.current === controller) {
          chatAbortRef.current = null
          chatInFlightRef.current = false
          if (mountedRef.current) {
            setChatRefreshing(false)
          }
        }
      }
    },
    [matchId],
  )

  const handleLoadOlderChat = useCallback(async () => {
    if (chatLoadingOlder || chatMessages.length === 0) return
    const oldestId = chatMessages[0]?.id
    if (!Number.isSafeInteger(oldestId) || oldestId <= 1) {
      setChatHasMoreOlder(false)
      return
    }
    setChatLoadingOlder(true)
    try {
      const res = await matchesApi.chat(matchId, {
        limit: CHAT_PAGE_LIMIT,
        beforeId: oldestId,
      })
      if (!mountedRef.current) return
      const older = Array.isArray(res?.messages) ? res.messages : []
      setChatMessages((prev) =>
        mergeChatMessages(older, prev, { deletedIds: deletedChatIdsRef.current }),
      )
      setChatHasMoreOlder(Boolean(res?.hasMore))
    } catch (err) {
      if (mountedRef.current) {
        setChatError(err?.message || 'Unable to load older chat messages.')
      }
    } finally {
      if (mountedRef.current) {
        setChatLoadingOlder(false)
      }
    }
  }, [chatLoadingOlder, chatMessages, matchId])

  const handleChatMessage = useCallback((message) => {
    if (!message || message.id == null) return
    if (Number.isSafeInteger(message.id) && message.id > chatLastIdRef.current) {
      chatLastIdRef.current = message.id
    }
    setChatMessages((prev) =>
      mergeChatMessages(prev, [message], { deletedIds: deletedChatIdsRef.current }),
    )
  }, [])

  const handleChatDeleted = useCallback((messageId) => {
    if (messageId == null) return
    deletedChatIdsRef.current.add(messageId)
    setChatMessages((prev) =>
      prev.map((msg) =>
        msg.id === messageId ? { ...msg, text: '', status: 'deleted' } : msg,
      ),
    )
  }, [])

  const handleStreamLive = useCallback(() => {
    if (hasLoadedChatRef.current) {
      const afterId = chatLastIdRef.current > 0 ? chatLastIdRef.current : null
      loadChat({ supersede: false, silent: true, afterId })
    }
  }, [loadChat])

  // Abort in-flight requests and clear load flags ONLY when match/user/role/token identity changes.
  // Intentionally independent of page `status` transitions or Retry.
  useEffect(() => {
    return () => {
      predictionsAbortRef.current?.abort()
      predictionsAbortRef.current = null
      predictionsInFlightRef.current = false
      hasLoadedPredictionsRef.current = false
    }
  }, [predictionsIdentity])

  // If the user is already viewing the Predictions tab when a valid fan identity activates, load once.
  useEffect(() => {
    if (
      activeTab === 'predictions' &&
      user?.role === 'fan' &&
      token &&
      !hasLoadedPredictionsRef.current &&
      !predictionsInFlightRef.current
    ) {
      loadPredictions({ supersede: true, silent: true })
    }
  }, [activeTab, predictionsIdentity, user?.role, token, loadPredictions])

  const loadSummaries = useCallback(
    async ({ signal } = {}) => {
      try {
        const res = await matchesApi.summaries(matchId, { signal })
        if (!mountedRef.current || signal?.aborted) return
        const nextMap = {}
        for (const item of Array.isArray(res?.summaries) ? res.summaries : []) {
          if (item && (item.inningsNumber === 1 || item.inningsNumber === 2)) {
            nextMap[item.inningsNumber] = item
          }
        }
        setSummariesByInnings(nextMap)
        const ctx = snapshotContextRef.current
        if (ctx.match && ctx.scoreboard) {
          saveOfflineScorecard(matchId, {
            match: ctx.match,
            scoreboard: ctx.scoreboard,
            players: ctx.players,
            summaries: nextMap,
            syncedAt: ctx.lastSyncedAt || new Date().toISOString(),
          }).catch(() => {})
        }
      } catch {
        // Summaries are best-effort editorial enrichment; never block scorecard
      }
    },
    [matchId],
  )

  const handleInningsSummaryFrame = useCallback(
    (frame) => {
      if (
        !frame ||
        frame.matchId !== matchId ||
        (frame.inningsNumber !== 1 && frame.inningsNumber !== 2)
      ) {
        return
      }
      setSummariesByInnings((prev) => {
        const next = {
          ...prev,
          [frame.inningsNumber]: {
            matchId,
            inningsNumber: frame.inningsNumber,
            inningsStatus: 'completed',
            status: frame.status,
            isAiGenerated: true,
            highlights: Array.isArray(frame.highlights) ? frame.highlights : [],
            evidence: frame.evidence && typeof frame.evidence === 'object' ? frame.evidence : {},
            model: frame.model ?? null,
            generatedAt: frame.generatedAt ?? null,
          },
        }
        if (frame.status === 'completed') {
          const ctx = snapshotContextRef.current
          if (ctx.match && ctx.scoreboard) {
            saveOfflineScorecard(matchId, {
              match: ctx.match,
              scoreboard: ctx.scoreboard,
              players: ctx.players,
              summaries: next,
              syncedAt: ctx.lastSyncedAt || new Date().toISOString(),
            }).catch(() => {})
          }
        }
        return next
      })
    },
    [matchId],
  )

  // Initial load for matchId / retry (falls back to saved public offline scorecard when offline)
  useEffect(() => {
    const controller = new AbortController()
    let active = true
    ballsMapRef.current = new Map()
    async function load() {
      try {
        const detail = await matchesApi.detail(matchId, { signal: controller.signal })
        if (!active) return

        const syncedAt = new Date().toISOString()
        setMatch(detail.match)
        setPlayers(Array.isArray(detail.players) ? detail.players : [])
        setScoreboard(detail.scoreboard)
        setSummariesByInnings({})
        setIsOfflineSnapshot(false)
        setLastSyncedAt(syncedAt)
        setSyncError('')

        // Save strictly public scorecard snapshot for offline revisits
        saveOfflineScorecard(matchId, {
          match: detail.match,
          scoreboard: detail.scoreboard,
          players: detail.players,
          syncedAt,
        }).catch(() => {})

        const ballResult = await fetchAllBallsSince(matchId, 0, { signal: controller.signal })
        if (!active) return

        applyBallList(ballResult.balls, { replace: true })
        setHasMoreHistory(ballResult.hasMore)
        setStreamInitialSince(
          Number.isSafeInteger(detail.match?.lastEventSeq) ? detail.match.lastEventSeq : 0,
        )
        setStatus('ready')

        // Best-effort initial analytics & innings summaries fetches tied to parent cancellation
        loadAnalytics({ supersede: true, signal: controller.signal })
        loadSummaries({ signal: controller.signal })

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

        // Try loading a previously saved public offline scorecard snapshot (only for network/server failure, not 404)
        if (err?.status !== 404) {
          const cached = await loadOfflineScorecard(matchId)
          if (!active) return
          if (cached?.match && cached?.scoreboard) {
            setMatch(cached.match)
            setPlayers(Array.isArray(cached.players) ? cached.players : [])
            setScoreboard(cached.scoreboard)
            setSummariesByInnings(cached.summaries && typeof cached.summaries === 'object' ? cached.summaries : {})
            setIsOfflineSnapshot(true)
            setLastSyncedAt(cached.lastSyncedAt || null)
            setSyncError(
              navigator.onLine === false
                ? ''
                : err?.message || 'Unable to refresh live data. Showing saved scorecard.',
            )
            setStreamInitialSince(null)
            setActiveTab('scorecard')
            setStatus('ready')
            return
          }
        }

        setIsOfflineSnapshot(false)
        setErrorInfo({
          status: err?.status ?? 0,
          message:
            navigator.onLine === false
              ? 'You are offline and no saved scorecard snapshot exists for this match yet. Open this match once while online to cache it.'
              : err?.message || 'Unable to load match details.',
        })
        setStatus('error')
      }
    }

    load()

    return () => {
      active = false
      controller.abort()
    }
  }, [matchId, reloadToken, applyBallList, loadAnalytics, loadSummaries])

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
        if (frame.eventType === 'innings_change' || frame.eventType === 'match_completed') {
          loadSummaries()
        }
        if (
          (frame.eventType === 'innings_change' || frame.eventType === 'match_completed') &&
          (hasLoadedPredictionsRef.current || activeTabRef.current === 'predictions')
        ) {
          loadPredictions({ supersede: true, silent: true })
        }
        return
      }
      if (
        frame.eventType === 'predictions_locked' ||
        frame.eventType === 'over_settled' ||
        frame.eventType === 'predictions_voided'
      ) {
        if (hasLoadedPredictionsRef.current || activeTabRef.current === 'predictions') {
          loadPredictions({ supersede: true, silent: true })
        }
      }
    },
    [matchId, applyBallList, scheduleDetailRefresh, loadPredictions, loadSummaries],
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

  const handleAnalyticsFrame = useCallback(
    (frame) => {
      if (!frame || frame.matchId !== matchId) return
      const incomingSeq = Number.isSafeInteger(frame.lastEventSeq) ? frame.lastEventSeq : null
      // Prevent stale side-channel analytics frames from rolling back newer state
      if (incomingSeq !== null && incomingSeq < analyticsSeqRef.current) return
      if (incomingSeq !== null) {
        analyticsSeqRef.current = incomingSeq
      }

      setAnalytics((prev) => {
        if (!prev) {
          const points = frame.latestMomentumPoint ? [frame.latestMomentumPoint] : []
          return {
            matchId,
            lastEventSeq: incomingSeq ?? 0,
            winProbability: frame.winProbability ?? null,
            momentum: {
              isEstimate: true,
              methodologyVersion: frame.winProbability?.methodologyVersion ?? null,
              scale: { min: -100, max: 100, positiveSide: 'A', negativeSide: 'B' },
              inningsDividerAfter: null,
              points,
            },
          }
        }

        const prevPoints = Array.isArray(prev.momentum?.points) ? prev.momentum.points : []
        const nextPoints = frame.latestMomentumPoint
          ? mergeMomentumPoints(prevPoints, [frame.latestMomentumPoint])
          : prevPoints

        const inningsDividerAfter = resolveInningsDivider(
          nextPoints,
          prev.momentum?.inningsDividerAfter ?? null,
        )

        return {
          ...prev,
          lastEventSeq: incomingSeq ?? prev.lastEventSeq,
          winProbability: frame.winProbability ?? prev.winProbability,
          momentum: {
            ...prev.momentum,
            inningsDividerAfter,
            points: nextPoints,
          },
        }
      })
      setAnalyticsStatus('ready')
      setAnalyticsError('')
    },
    [matchId],
  )

  const handleResync = useCallback(async () => {
    const detail = await matchesApi.detail(matchId)
    const ballResult = await fetchAllBallsSince(matchId, 0)
    if (!mountedRef.current) return detail.match?.lastEventSeq ?? 0
    const syncedAt = new Date().toISOString()
    clearRefreshTimer()
    refreshAttemptRef.current = 0
    setMatch(detail.match)
    setPlayers(Array.isArray(detail.players) ? detail.players : [])
    setScoreboard(detail.scoreboard)
    setIsOfflineSnapshot(false)
    setLastSyncedAt(syncedAt)
    setSyncError('')
    saveOfflineScorecard(matchId, {
      match: detail.match,
      scoreboard: detail.scoreboard,
      players: detail.players,
      summaries: snapshotContextRef.current.summaries,
      syncedAt,
    }).catch(() => {})
    applyBallList(ballResult.balls, { replace: true })
    setHasMoreHistory(ballResult.hasMore)

    loadAnalytics({ supersede: true, silent: true })
    loadSummaries()
    if (hasLoadedPredictionsRef.current || activeTabRef.current === 'predictions') {
      loadPredictions({ supersede: true, silent: true })
    }

    try {
      const commentaryItems = await fetchAllCommentarySince(matchId, 0)
      if (mountedRef.current && commentaryItems.length > 0) {
        setAiCommentary((prev) => mergeAiCommentary(prev, commentaryItems))
      }
    } catch {
      // Ignore commentary refresh failure
    }

    return Number.isSafeInteger(detail.match?.lastEventSeq) ? detail.match.lastEventSeq : 0
  }, [matchId, applyBallList, clearRefreshTimer, loadAnalytics, loadPredictions, loadSummaries])

  const handleManualSync = useCallback(async () => {
    if (syncingSnapshot) return
    setSyncingSnapshot(true)
    setSyncError('')
    try {
      const seq = await handleResync()
      if (mountedRef.current) {
        setStreamInitialSince(seq)
      }
    } catch (err) {
      if (mountedRef.current) {
        // Preserve previous valid offline snapshot on failed refresh!
        setSyncError(
          navigator.onLine === false
            ? 'Still offline. Showing your last saved scorecard snapshot.'
            : err?.message || 'Refresh failed. Your last saved scorecard snapshot is preserved.',
        )
      }
    } finally {
      if (mountedRef.current) {
        setSyncingSnapshot(false)
      }
    }
  }, [syncingSnapshot, handleResync])

  // Auto-refresh ONCE per reconnect transition after showing an offline snapshot
  useEffect(() => {
    if (!isOnline || !isOfflineSnapshot) {
      autoSyncedForOnlineRef.current = false
      return
    }
    if (status === 'ready' && !autoSyncedForOnlineRef.current) {
      autoSyncedForOnlineRef.current = true
      handleManualSync()
    }
  }, [isOnline, isOfflineSnapshot, status, handleManualSync])

  const stream = useMatchStream({
    matchId,
    enabled: status === 'ready' && streamInitialSince !== null && isOnline && !isOfflineSnapshot,
    initialSince: streamInitialSince ?? 0,
    token,
    onEvent: handleStreamEvent,
    onCommentary: handleCommentaryFrame,
    onAnalytics: handleAnalyticsFrame,
    onInningsSummary: handleInningsSummaryFrame,
    onChat: handleChatMessage,
    onChatDeleted: handleChatDeleted,
    onLive: handleStreamLive,
    onResync: handleResync,
  })

  const handleRetry = useCallback(() => {
    setStatus('loading')
    setErrorInfo({ status: 0, message: '' })
    setStreamInitialSince(null)
    setAiCommentary(new Map())
    setAnalyticsError('')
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

  // If opened directly via ?tab=chat, load chat history once the match is ready
  useEffect(() => {
    if (status === 'ready' && activeTab === 'chat' && !hasLoadedChatRef.current && !chatInFlightRef.current) {
      loadChat()
    }
  }, [status, activeTab, loadChat])

  const activateTab = useCallback(
    (tabKey) => {
      setActiveTab(tabKey)
      if (typeof window !== 'undefined') {
        try {
          const url = new URL(window.location.href)
          if (tabKey === 'feed') url.searchParams.delete('tab')
          else url.searchParams.set('tab', tabKey)
          window.history.replaceState({}, '', `${url.pathname}${url.search}`)
        } catch {
          // Ignore URL sync errors
        }
      }
      if (
        tabKey === 'analytics' &&
        (!hasFullAnalyticsHistoryRef.current ||
          analyticsStatus === 'idle' ||
          analyticsStatus === 'error')
      ) {
        loadAnalytics()
      } else if (
        tabKey === 'predictions' &&
        user?.role === 'fan' &&
        token &&
        (!hasLoadedPredictionsRef.current || predictionsStatus === 'error')
      ) {
        loadPredictions()
      } else if (
        tabKey === 'chat' &&
        (!hasLoadedChatRef.current || chatStatus === 'idle' || chatStatus === 'error')
      ) {
        loadChat()
      }
    },
    [
      analyticsStatus,
      chatStatus,
      loadAnalytics,
      loadChat,
      loadPredictions,
      predictionsStatus,
      token,
      user?.role,
    ],
  )

  const handleTabKeyDown = useCallback(
    (event, currentKey) => {
      const idx = MATCH_TABS.indexOf(currentKey)
      if (idx === -1) return
      let nextIdx = -1
      if (event.key === 'ArrowRight') nextIdx = (idx + 1) % MATCH_TABS.length
      else if (event.key === 'ArrowLeft') nextIdx = (idx - 1 + MATCH_TABS.length) % MATCH_TABS.length
      else if (event.key === 'Home') nextIdx = 0
      else if (event.key === 'End') nextIdx = MATCH_TABS.length - 1
      if (nextIdx === -1) return
      event.preventDefault()
      const nextKey = MATCH_TABS[nextIdx]
      activateTab(nextKey)
      tabRefs.current[nextKey]?.focus()
    },
    [activateTab],
  )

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

      {!isOnline || isOfflineSnapshot ? (
        <div className="offline-banner" role="status" aria-live="polite">
          <div className="offline-banner-copy">
            <div className="offline-banner-title">
              <span className="pill-offline">Offline</span>
              <span>
                {lastSyncedAt
                  ? `Saved scorecard · Last synced ${formatSyncTimestamp(lastSyncedAt)}`
                  : 'Viewing offline snapshot'}
              </span>
            </div>
            <p className="offline-banner-text">
              {syncError ||
                'Information shown below may be stale. Live WebSocket updates are paused until you reconnect.'}
            </p>
          </div>
          <div className="offline-banner-actions">
            <button
              type="button"
              className="btn btn-sm"
              onClick={handleManualSync}
              disabled={syncingSnapshot}
            >
              {syncingSnapshot ? 'Syncing…' : 'Retry sync'}
            </button>
          </div>
        </div>
      ) : lastSyncedAt ? (
        <div className="sync-meta-row">
          <span>
            Offline scorecard saved · Last synced {formatSyncTimestamp(lastSyncedAt)}
          </span>
        </div>
      ) : null}

      <ScoreboardHero
        match={match}
        scoreboard={scoreboard}
        streamStatus={stream.status}
        streamMessage={stream.message}
        isOfflineSnapshot={isOfflineSnapshot || !isOnline}
        onOpenScorecard={() => activateTab('scorecard')}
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
        {[
          { key: 'feed', label: 'Ball-by-ball' },
          { key: 'scorecard', label: 'Scorecard' },
          { key: 'analytics', label: 'Analytics' },
          { key: 'predictions', label: 'Predictions' },
          { key: 'chat', label: 'Chat' },
          { key: 'ask', label: 'Ask Match' },
        ].map(({ key, label }) => {
          const isSelected = activeTab === key
          return (
            <button
              key={key}
              ref={(el) => {
                tabRefs.current[key] = el
              }}
              type="button"
              role="tab"
              id={`mc-tab-${key}`}
              tabIndex={isSelected ? 0 : -1}
              aria-selected={isSelected}
              aria-controls={`mc-panel-${key}`}
              className={`mc-tab-btn${isSelected ? ' active' : ''}`}
              onClick={() => activateTab(key)}
              onKeyDown={(e) => handleTabKeyDown(e, key)}
            >
              {label}
            </button>
          )
        })}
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
      ) : activeTab === 'scorecard' ? (
        <div id="mc-panel-scorecard" role="tabpanel" aria-labelledby="mc-tab-scorecard">
          <ScorecardTab
            match={match}
            scoreboard={scoreboard}
            players={players}
            summariesByInnings={summariesByInnings}
            isOfflineSnapshot={isOfflineSnapshot || !isOnline}
          />
        </div>
      ) : activeTab === 'analytics' ? (
        <div id="mc-panel-analytics" role="tabpanel" aria-labelledby="mc-tab-analytics">
          <AnalyticsTab
            match={match}
            analytics={analytics}
            status={analyticsStatus}
            errorMessage={analyticsError}
            onRetry={() => loadAnalytics({ supersede: true })}
          />
        </div>
      ) : activeTab === 'predictions' ? (
        <div id="mc-panel-predictions" role="tabpanel" aria-labelledby="mc-tab-predictions">
          <PredictionsPanel
            key={`${match.id}-${user?.id ?? 'anon'}`}
            match={match}
            scoreboard={scoreboard}
            balls={balls}
            user={user}
            token={token}
            authLoading={authLoading}
            predictionsData={predictionsData}
            status={predictionsStatus}
            isRefreshing={predictionsRefreshing}
            errorMessage={predictionsError}
            onRetry={() => loadPredictions({ supersede: true })}
            onPredictionCreated={(created) => {
              setPredictionsState((prev) => {
                if (prev.identity !== predictionsIdentity) return prev
                const prevList = Array.isArray(prev.data?.predictions)
                  ? prev.data.predictions
                  : []
                const exists = prevList.some(
                  (p) => p.innings === created.innings && p.over === created.over,
                )
                if (exists) return prev
                const prevSummary = prev.data?.summary ?? {}
                return {
                  ...prev,
                  data: {
                    matchId: match.id,
                    predictions: [...prevList, created],
                    summary: {
                      ...prevSummary,
                      pendingCount: (prevSummary.pendingCount ?? 0) + 1,
                    },
                  },
                }
              })
              loadPredictions({ supersede: true, silent: true })
            }}
            onRefresh={() => loadPredictions({ supersede: true, silent: true })}
            onManualRefresh={() =>
              loadPredictions({ supersede: true, silent: true, showManualError: true })
            }
          />
        </div>
      ) : activeTab === 'chat' ? (
        <div id="mc-panel-chat" role="tabpanel" aria-labelledby="mc-tab-chat">
          <ChatPanel
            matchId={match.id}
            user={user}
            token={token}
            messages={chatMessages}
            hasMoreOlder={chatHasMoreOlder}
            loadingOlder={chatLoadingOlder}
            status={chatStatus}
            errorMessage={chatError}
            isRefreshing={chatRefreshing}
            onRetry={() => loadChat({ supersede: true })}
            onRefresh={() => loadChat({ supersede: true, silent: true, showManualError: true })}
            onLoadOlder={handleLoadOlderChat}
            onMessageCreated={handleChatMessage}
            onMessageDeleted={handleChatDeleted}
          />
        </div>
      ) : null}

      <div
        id="mc-panel-ask"
        role="tabpanel"
        aria-labelledby="mc-tab-ask"
        hidden={activeTab !== 'ask'}
      >
        <AskMatchPanel key={match.id} match={match} token={token} />
      </div>
    </section>
  )
}
