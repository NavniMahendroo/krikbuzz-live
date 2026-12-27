/**
 * Versioned public-only offline scorecard snapshot store (IndexedDB + safe in-memory fallback).
 *
 * Security & privacy contract:
 * - Stores ONLY explicitly allowlisted PUBLIC cricket scorecard fields and COMPLETED,
 *   validated 3-highlight AI innings summaries.
 * - NEVER stores JWTs, user IDs, emails, roles, chat messages, predictions, Ask Match results,
 *   admin state, or pending/generating/failed summaries.
 * - Keyed strictly by `matchId` with schema version checking (`SNAPSHOT_VERSION = 2`).
 * - Safely reads legacy `snapshotVersion === 1` records (upgraded with empty `summaries`).
 */

export const OFFLINE_DB_NAME = 'krikbuzz-offline-scorecards'
export const OFFLINE_DB_VERSION = 1
export const OFFLINE_STORE_NAME = 'scorecards'
export const SNAPSHOT_VERSION = 2
const VALID_CATEGORIES = new Set([
  'batting',
  'bowling',
  'partnership',
  'wicket',
  'turning_point',
  'over',
  'finish',
])

const memoryFallback = new Map()

function sanitizeTeam(team) {
  if (!team || typeof team !== 'object') return { name: '', short: '' }
  return {
    name: typeof team.name === 'string' ? team.name : '',
    short: typeof team.short === 'string' ? team.short : '',
  }
}

function sanitizeMatch(match) {
  if (!match || typeof match !== 'object' || typeof match.id !== 'string' || !match.id.trim()) {
    return null
  }
  return {
    id: match.id,
    title: typeof match.title === 'string' ? match.title : '',
    format: typeof match.format === 'string' ? match.format : 'T20',
    totalOvers: Number.isInteger(match.totalOvers) ? match.totalOvers : 20,
    venue: typeof match.venue === 'string' ? match.venue : '',
    scheduledAt: typeof match.scheduledAt === 'string' ? match.scheduledAt : null,
    status:
      match.status === 'live' || match.status === 'completed' || match.status === 'upcoming'
        ? match.status
        : 'upcoming',
    isSimulated: Boolean(match.isSimulated),
    simulationLabel: typeof match.simulationLabel === 'string' ? match.simulationLabel : '',
    teamA: sanitizeTeam(match.teamA),
    teamB: sanitizeTeam(match.teamB),
    toss:
      match.toss &&
      (match.toss.winnerSide === 'A' || match.toss.winnerSide === 'B') &&
      (match.toss.decision === 'bat' || match.toss.decision === 'bowl')
        ? { winnerSide: match.toss.winnerSide, decision: match.toss.decision }
        : null,
    currentInnings: match.currentInnings === 2 ? 2 : 1,
    targetRuns: Number.isFinite(match.targetRuns) ? match.targetRuns : null,
    winnerSide:
      match.winnerSide === 'A' ||
      match.winnerSide === 'B' ||
      match.winnerSide === 'tie' ||
      match.winnerSide === 'no_result'
        ? match.winnerSide
        : null,
    resultSummary: typeof match.resultSummary === 'string' ? match.resultSummary : null,
    lastEventSeq: Number.isSafeInteger(match.lastEventSeq) ? match.lastEventSeq : 0,
  }
}

function sanitizeBatter(b) {
  if (!b || typeof b !== 'object' || b.playerId == null) return null
  return {
    playerId: b.playerId,
    name: typeof b.name === 'string' ? b.name : '',
    runs: Number.isFinite(b.runs) ? b.runs : 0,
    ballsFaced: Number.isFinite(b.ballsFaced) ? b.ballsFaced : 0,
    fours: Number.isFinite(b.fours) ? b.fours : 0,
    sixes: Number.isFinite(b.sixes) ? b.sixes : 0,
    strikeRate: Number.isFinite(b.strikeRate) ? b.strikeRate : 0,
    isOut: Boolean(b.isOut),
    dismissalText: typeof b.dismissalText === 'string' ? b.dismissalText : '',
  }
}

function sanitizeBowler(bw) {
  if (!bw || typeof bw !== 'object' || bw.playerId == null) return null
  return {
    playerId: bw.playerId,
    name: typeof bw.name === 'string' ? bw.name : '',
    overs: typeof bw.overs === 'string' ? bw.overs : '0.0',
    maidens: Number.isFinite(bw.maidens) ? bw.maidens : 0,
    runsConceded: Number.isFinite(bw.runsConceded) ? bw.runsConceded : 0,
    wickets: Number.isFinite(bw.wickets) ? bw.wickets : 0,
    economy: Number.isFinite(bw.economy) ? bw.economy : 0,
  }
}

function sanitizeFow(f) {
  if (!f || typeof f !== 'object') return null
  return {
    wicketNumber: Number.isFinite(f.wicketNumber) ? f.wicketNumber : 0,
    score: Number.isFinite(f.score) ? f.score : 0,
    over: typeof f.over === 'string' ? f.over : '0.0',
    dismissedPlayerName: typeof f.dismissedPlayerName === 'string' ? f.dismissedPlayerName : '',
  }
}

function sanitizeInnings(inn) {
  if (!inn || typeof inn !== 'object') return null
  const extras = inn.extras && typeof inn.extras === 'object' ? inn.extras : {}
  return {
    inningsNumber: inn.inningsNumber === 2 ? 2 : 1,
    battingTeamSide: inn.battingTeamSide === 'B' ? 'B' : 'A',
    bowlingTeamSide: inn.bowlingTeamSide === 'A' ? 'A' : 'B',
    status:
      inn.status === 'in_progress' || inn.status === 'completed' ? inn.status : 'pending',
    runs: Number.isFinite(inn.runs) ? inn.runs : 0,
    wickets: Number.isFinite(inn.wickets) ? inn.wickets : 0,
    legalBalls: Number.isFinite(inn.legalBalls) ? inn.legalBalls : 0,
    overs: typeof inn.overs === 'string' ? inn.overs : '0.0',
    runRate: Number.isFinite(inn.runRate) ? inn.runRate : 0,
    targetRuns: Number.isFinite(inn.targetRuns) ? inn.targetRuns : null,
    runsNeeded: Number.isFinite(inn.runsNeeded) ? inn.runsNeeded : null,
    ballsRemaining: Number.isFinite(inn.ballsRemaining) ? inn.ballsRemaining : null,
    requiredRunRate: Number.isFinite(inn.requiredRunRate) ? inn.requiredRunRate : null,
    isFreeHit: false,
    extras: {
      total: Number.isFinite(extras.total) ? extras.total : 0,
      wides: Number.isFinite(extras.wides) ? extras.wides : 0,
      noBalls: Number.isFinite(extras.noBalls) ? extras.noBalls : 0,
      byes: Number.isFinite(extras.byes) ? extras.byes : 0,
      legByes: Number.isFinite(extras.legByes) ? extras.legByes : 0,
    },
    batters: Array.isArray(inn.batters) ? inn.batters.map(sanitizeBatter).filter(Boolean) : [],
    bowlers: Array.isArray(inn.bowlers) ? inn.bowlers.map(sanitizeBowler).filter(Boolean) : [],
    fallOfWickets: Array.isArray(inn.fallOfWickets)
      ? inn.fallOfWickets.map(sanitizeFow).filter(Boolean)
      : [],
    activeState: null,
    currentOverDeliveries: [],
  }
}

function sanitizeScoreboard(scoreboard) {
  if (!scoreboard || typeof scoreboard !== 'object') return null
  return {
    currentInnings: scoreboard.currentInnings === 2 ? 2 : 1,
    innings: Array.isArray(scoreboard.innings)
      ? scoreboard.innings.map(sanitizeInnings).filter(Boolean)
      : [],
  }
}

function sanitizePlayers(players) {
  if (!Array.isArray(players)) return []
  return players
    .filter((p) => p && p.id != null)
    .map((p) => ({
      id: p.id,
      teamSide: p.teamSide === 'B' ? 'B' : 'A',
      name: typeof p.name === 'string' ? p.name : '',
      role: typeof p.role === 'string' ? p.role : 'batter',
      battingOrder: Number.isInteger(p.battingOrder) ? p.battingOrder : 1,
    }))
}

function sanitizeEvidenceMap(rawEvidence) {
  if (!rawEvidence || typeof rawEvidence !== 'object' || Array.isArray(rawEvidence)) {
    return {}
  }
  const safe = {}
  for (const [key, entry] of Object.entries(rawEvidence)) {
    if (!entry || typeof entry !== 'object') continue
    const label = typeof entry.label === 'string' ? entry.label : typeof entry.name === 'string' ? entry.name : key
    const value = typeof entry.value === 'string' ? entry.value : ''
    if (!label && !value) continue
    safe[key] = { key, label, value }
  }
  return safe
}

function sanitizeSingleSummary(matchId, inningsNumber, raw) {
  if (!raw || typeof raw !== 'object') return null
  // STRICT: NEVER cache pending, generating, failed, or not_ready summaries as completed
  if (raw.status !== 'completed') return null
  if (!Array.isArray(raw.highlights) || raw.highlights.length !== 3) return null

  const highlights = []
  for (const h of raw.highlights) {
    if (!h || typeof h !== 'object') return null
    const headline = typeof h.headline === 'string' ? h.headline.trim() : ''
    const summaryText =
      typeof h.summary === 'string'
        ? h.summary.trim()
        : typeof h.explanation === 'string'
          ? h.explanation.trim()
          : ''
    const subject = typeof h.subject === 'string' ? h.subject.trim() : ''
    const statDetail =
      typeof h.statDetail === 'string'
        ? h.statDetail.trim()
        : typeof h.statLine === 'string'
          ? h.statLine.trim()
          : ''
    if (!headline || !summaryText || !subject || !statDetail) return null
    const evidenceKeys = Array.isArray(h.evidenceKeys)
      ? h.evidenceKeys.filter((k) => typeof k === 'string' && k.trim())
      : Array.isArray(h.evidenceRefs)
        ? h.evidenceRefs.filter((k) => typeof k === 'string' && k.trim())
        : []
    highlights.push({
      category: VALID_CATEGORIES.has(h.category) ? h.category : 'turning_point',
      headline,
      summary: summaryText,
      subject,
      statDetail,
      evidenceKeys,
    })
  }

  return {
    matchId,
    inningsNumber,
    inningsStatus: 'completed',
    status: 'completed',
    isAiGenerated: true,
    highlights,
    evidence: sanitizeEvidenceMap(raw.evidence),
    model: typeof raw.model === 'string' ? raw.model : null,
    generatedAt: typeof raw.generatedAt === 'string' ? raw.generatedAt : null,
  }
}

export function sanitizeCompletedSummaries(matchId, rawSummaries) {
  if (!rawSummaries || typeof rawSummaries !== 'object' || Array.isArray(rawSummaries)) {
    return {}
  }
  const safe = {}
  for (const inningsNumber of [1, 2]) {
    const candidate = rawSummaries[inningsNumber] ?? rawSummaries[String(inningsNumber)]
    const sanitized = sanitizeSingleSummary(matchId, inningsNumber, candidate)
    if (sanitized) {
      safe[inningsNumber] = sanitized
    }
  }
  return safe
}

export function buildPublicScorecardSnapshot(
  matchId,
  { match, scoreboard, players, summaries, syncedAt },
) {
  const safeMatch = sanitizeMatch(match)
  const safeScoreboard = sanitizeScoreboard(scoreboard)
  if (!safeMatch || safeMatch.id !== matchId || !safeScoreboard) {
    return null
  }
  return {
    snapshotVersion: SNAPSHOT_VERSION,
    matchId,
    source: 'offline_snapshot',
    lastSyncedAt: typeof syncedAt === 'string' ? syncedAt : new Date().toISOString(),
    match: safeMatch,
    scoreboard: safeScoreboard,
    players: sanitizePlayers(players),
    summaries: sanitizeCompletedSummaries(matchId, summaries),
  }
}

function normalizeStoredRecord(matchId, raw) {
  if (!raw || typeof raw !== 'object') return null
  // Safely support v1 legacy snapshots (upgraded with empty summaries) and current v2
  if (raw.snapshotVersion !== 1 && raw.snapshotVersion !== SNAPSHOT_VERSION) {
    return null
  }
  return buildPublicScorecardSnapshot(matchId, {
    match: raw.match,
    scoreboard: raw.scoreboard,
    players: raw.players,
    summaries: raw.snapshotVersion === SNAPSHOT_VERSION ? raw.summaries : {},
    syncedAt: raw.lastSyncedAt,
  })
}

function hasIndexedDb() {
  return typeof indexedDB !== 'undefined' && indexedDB !== null
}

function openOfflineDb() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(OFFLINE_DB_NAME, OFFLINE_DB_VERSION)
    request.onupgradeneeded = () => {
      const db = request.result
      if (!db.objectStoreNames.contains(OFFLINE_STORE_NAME)) {
        db.createObjectStore(OFFLINE_STORE_NAME, { keyPath: 'matchId' })
      }
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error || new Error('IndexedDB open failed'))
  })
}

export async function saveOfflineScorecard(matchId, payload) {
  const snapshot = buildPublicScorecardSnapshot(matchId, payload)
  if (!snapshot) return null

  if (!hasIndexedDb()) {
    memoryFallback.set(matchId, snapshot)
    return snapshot
  }

  let db
  try {
    db = await openOfflineDb()
    await new Promise((resolve, reject) => {
      const tx = db.transaction(OFFLINE_STORE_NAME, 'readwrite')
      tx.objectStore(OFFLINE_STORE_NAME).put(snapshot)
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error || new Error('IndexedDB write failed'))
      tx.onabort = () => reject(tx.error || new Error('IndexedDB write aborted'))
    })
    return snapshot
  } catch {
    memoryFallback.set(matchId, snapshot)
    return snapshot
  } finally {
    db?.close?.()
  }
}

export async function loadOfflineScorecard(matchId) {
  if (!matchId || typeof matchId !== 'string') return null

  if (!hasIndexedDb()) {
    return normalizeStoredRecord(matchId, memoryFallback.get(matchId))
  }

  let db
  try {
    db = await openOfflineDb()
    const raw = await new Promise((resolve, reject) => {
      const tx = db.transaction(OFFLINE_STORE_NAME, 'readonly')
      const req = tx.objectStore(OFFLINE_STORE_NAME).get(matchId)
      req.onsuccess = () => resolve(req.result ?? null)
      req.onerror = () => reject(req.error || new Error('IndexedDB read failed'))
    })
    return normalizeStoredRecord(matchId, raw)
  } catch {
    return normalizeStoredRecord(matchId, memoryFallback.get(matchId))
  } finally {
    db?.close?.()
  }
}

export async function listOfflineScorecards() {
  let rawEntries
  if (!hasIndexedDb()) {
    rawEntries = [...memoryFallback.entries()]
  } else {
    let db
    try {
      db = await openOfflineDb()
      const all = await new Promise((resolve, reject) => {
        const tx = db.transaction(OFFLINE_STORE_NAME, 'readonly')
        const req = tx.objectStore(OFFLINE_STORE_NAME).getAll()
        req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : [])
        req.onerror = () => reject(req.error || new Error('IndexedDB read all failed'))
      })
      rawEntries = all.map((item) => [item?.matchId, item])
    } catch {
      rawEntries = [...memoryFallback.entries()]
    } finally {
      db?.close?.()
    }
  }

  const normalized = []
  for (const [id, raw] of rawEntries) {
    if (typeof id !== 'string') continue
    const snap = normalizeStoredRecord(id, raw)
    if (!snap) continue
    normalized.push({
      matchId: snap.matchId,
      match: snap.match,
      scoreboard: snap.scoreboard,
      lastSyncedAt: snap.lastSyncedAt,
      completedSummaryCount: Object.keys(snap.summaries || {}).length,
    })
  }
  return normalized.sort((a, b) => String(b.lastSyncedAt).localeCompare(String(a.lastSyncedAt)))
}

export async function listOfflineScorecardIds() {
  const list = await listOfflineScorecards()
  return list.map((item) => item.matchId)
}

export async function clearAllOfflineScorecards() {
  memoryFallback.clear()
  if (!hasIndexedDb()) return
  let db
  try {
    db = await openOfflineDb()
    await new Promise((resolve, reject) => {
      const tx = db.transaction(OFFLINE_STORE_NAME, 'readwrite')
      tx.objectStore(OFFLINE_STORE_NAME).clear()
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error || new Error('IndexedDB clear failed'))
    })
  } catch {
    // Ignore storage clear errors
  } finally {
    db?.close?.()
  }
}
