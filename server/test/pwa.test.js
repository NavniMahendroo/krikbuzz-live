import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import {
  SNAPSHOT_VERSION,
  buildPublicScorecardSnapshot,
  clearAllOfflineScorecards,
  listOfflineScorecardIds,
  listOfflineScorecards,
  loadOfflineScorecard,
  saveOfflineScorecard,
} from '../../client/src/lib/offlineScorecardStore.js'

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..')
const MANIFEST_PATH = path.join(REPO_ROOT, 'client', 'public', 'manifest.webmanifest')
const SW_PATH = path.join(REPO_ROOT, 'client', 'public', 'sw.js')
const REGISTER_SW_PATH = path.join(REPO_ROOT, 'client', 'src', 'lib', 'registerServiceWorker.js')
const INDEX_HTML_PATH = path.join(REPO_ROOT, 'client', 'index.html')

describe('PWA manifest, service worker & offline scorecard security', () => {
  it('ships a valid Web App Manifest linked in index.html with verified PNG icons', () => {
    const html = fs.readFileSync(INDEX_HTML_PATH, 'utf8')
    assert.match(html, /rel="manifest"\s+href="\/manifest\.webmanifest"/)
    assert.match(html, /name="theme-color"/)

    const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'))
    assert.equal(manifest.display, 'standalone')
    assert.equal(manifest.start_url, '/matches')
    assert.equal(manifest.scope, '/')
    assert.ok(manifest.name && manifest.short_name && manifest.description)

    const icon192 = manifest.icons.find((i) => i.sizes === '192x192')
    const icon512 = manifest.icons.find((i) => i.sizes === '512x512')
    assert.ok(icon192, 'Expected 192x192 icon in manifest')
    assert.ok(icon512, 'Expected 512x512 icon in manifest')

    for (const [icon, expected] of [
      [icon192, 192],
      [icon512, 512],
    ]) {
      const iconFile = path.join(REPO_ROOT, 'client', 'public', icon.src.replace(/^\//, ''))
      const buf = fs.readFileSync(iconFile)
      assert.equal(buf.readUInt32BE(16), expected)
      assert.equal(buf.readUInt32BE(20), expected)
    }
  })

  it('enforces strict security, hashed vs unhashed cache strategies, and safe update lifecycle in sw.js', () => {
    const sw = fs.readFileSync(SW_PATH, 'utf8')
    const reg = fs.readFileSync(REGISTER_SW_PATH, 'utf8')
    // Versioned cache name bumped to v2 + old cache cleanup on activate
    assert.match(sw, /SHELL_CACHE_NAME\s*=\s*'krikbuzz-shell-v2'/)
    assert.match(sw, /caches\.delete\(key\)/)
    // Hashed assets cache-first; unhashed public assets stale-while-revalidate
    assert.match(sw, /isHashedAssetPath/)
    assert.match(sw, /isUnhashedPublicAssetPath/)
    assert.match(sw, /stale-while-revalidate/)
    // Does not force skipWaiting during install (preserves active session/unsaved work)
    const installBlock = sw.slice(sw.indexOf("addEventListener('install'"), sw.indexOf("addEventListener('activate'"))
    assert.ok(!installBlock.includes('skipWaiting'))
    // registerServiceWorker does not auto-reload or post redundant SKIP_WAITING
    assert.ok(!reg.includes("postMessage({ type: 'SKIP_WAITING' })"))
    assert.ok(!reg.includes('location.reload'))
    assert.match(reg, /controllerchange/)
    // Strictly ignore non-GET requests, cross-origin, /ws, /api/*, and Authorization headers
    assert.match(sw, /request\.method\s*!==\s*'GET'/)
    assert.match(sw, /url\.origin\s*!==\s*self\.location\.origin/)
    assert.match(sw, /url\.pathname\s*===\s*'\/ws'/)
    assert.match(sw, /url\.pathname\.startsWith\('\/api\/'\)/)
    assert.match(sw, /request\.headers\.has\('authorization'\)/)
    assert.match(sw, /no-store/)
  })

  it('stores only completed 3-highlight AI summaries and exposes offline match discovery metadata', async () => {
    await clearAllOfflineScorecards()
    assert.equal(SNAPSHOT_VERSION, 2)

    const baseMatch = {
      id: 'match-summary-test',
      title: 'NZ vs PAK',
      format: 'T20',
      totalOvers: 20,
      venue: 'Auckland',
      status: 'completed',
      teamA: { name: 'New Zealand', short: 'NZ' },
      teamB: { name: 'Pakistan', short: 'PAK' },
      resultSummary: 'Pakistan won by 5 wickets',
      lastEventSeq: 238,
    }
    const baseScoreboard = {
      currentInnings: 2,
      innings: [
        { inningsNumber: 1, battingTeamSide: 'A', bowlingTeamSide: 'B', status: 'completed', runs: 155, wickets: 7, overs: '20.0' },
        { inningsNumber: 2, battingTeamSide: 'B', bowlingTeamSide: 'A', status: 'completed', runs: 159, wickets: 5, overs: '18.4' },
      ],
    }

    const completedSummary = {
      status: 'completed',
      model: 'gemini-2.5-flash-lite',
      generatedAt: '2026-12-28T00:05:00.000Z',
      secretInternalPrompt: 'must-strip',
      highlights: [
        { category: 'batting', headline: 'H1', summary: 'S1', subject: 'Rizwan', statDetail: '34 (24)', evidenceKeys: ['batter.1'] },
        { category: 'bowling', headline: 'H2', summary: 'S2', subject: 'Shah', statDetail: '3/25', evidenceKeys: ['bowler.2'] },
        { category: 'partnership', headline: 'H3', summary: 'S3', subject: 'Khan & Wasim', statDetail: '30 (16)', evidenceKeys: ['partnership.5'] },
      ],
      evidence: {
        'batter.1': { key: 'batter.1', label: 'M. Rizwan', value: '34 (24b)' },
      },
    }

    const saved = await saveOfflineScorecard('match-summary-test', {
      match: baseMatch,
      scoreboard: baseScoreboard,
      players: [],
      syncedAt: '2026-12-28T00:10:00.000Z',
      summaries: {
        1: completedSummary,
        // Must NOT be stored!
        2: { status: 'pending', highlights: completedSummary.highlights },
      },
    })

    assert.ok(saved.summaries[1])
    assert.equal(saved.summaries[1].highlights.length, 3)
    assert.equal(saved.summaries[2], undefined)
    assert.ok(!JSON.stringify(saved).includes('secretInternalPrompt'))

    // Only 2 highlights must be rejected from cache
    const badSummarySnap = buildPublicScorecardSnapshot('match-summary-test', {
      match: baseMatch,
      scoreboard: baseScoreboard,
      players: [],
      summaries: { 1: { ...completedSummary, highlights: completedSummary.highlights.slice(0, 2) } },
    })
    assert.deepEqual(badSummarySnap.summaries, {})

    // Discovery list returns match metadata & summary count
    const list = await listOfflineScorecards()
    assert.equal(list.length, 1)
    assert.equal(list[0].matchId, 'match-summary-test')
    assert.equal(list[0].completedSummaryCount, 1)
    assert.equal(list[0].match.title, 'NZ vs PAK')

    await clearAllOfflineScorecards()
  })

  it('sanitizes offline scorecard snapshots strictly to public cricket fields and isolates by matchId', async () => {
    await clearAllOfflineScorecards()

    const poisonedInput = {
      token: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.secret',
      user: { id: 1, email: 'private@example.com', role: 'admin' },
      chatMessages: [{ id: 10, text: 'private chat' }],
      predictions: [{ over: 1, bucket: '6-10' }],
      syncedAt: '2026-12-28T00:00:00.000Z',
      match: {
        id: 'match-alpha',
        title: 'IND vs AUS',
        format: 'T20',
        totalOvers: 20,
        venue: 'Mumbai',
        scheduledAt: '2026-12-28T14:00:00.000Z',
        status: 'completed',
        isSimulated: true,
        simulationLabel: 'Simulated',
        teamA: { name: 'India', short: 'IND' },
        teamB: { name: 'Australia', short: 'AUS' },
        currentInnings: 2,
        winnerSide: 'A',
        resultSummary: 'India won by 10 runs',
        lastEventSeq: 240,
        secretAdminFlag: true,
      },
      scoreboard: {
        currentInnings: 2,
        innings: [
          {
            inningsNumber: 1,
            battingTeamSide: 'A',
            bowlingTeamSide: 'B',
            status: 'completed',
            runs: 180,
            wickets: 5,
            legalBalls: 120,
            overs: '20.0',
            runRate: 9.0,
            extras: { total: 8, wides: 4, noBalls: 1, byes: 1, legByes: 2 },
            batters: [
              {
                playerId: 1,
                name: 'R. Sharma',
                runs: 72,
                ballsFaced: 44,
                fours: 7,
                sixes: 4,
                strikeRate: 163.64,
                isOut: true,
                dismissalText: 'c Maxwell b Starc',
                email: 'leak@example.com',
              },
            ],
            bowlers: [
              {
                playerId: 12,
                name: 'M. Starc',
                overs: '4.0',
                maidens: 0,
                runsConceded: 34,
                wickets: 2,
                economy: 8.5,
              },
            ],
            fallOfWickets: [{ wicketNumber: 1, score: 45, over: '5.2', dismissedPlayerName: 'V. Kohli' }],
          },
        ],
      },
      players: [{ id: 1, teamSide: 'A', name: 'R. Sharma', role: 'batter', battingOrder: 1, jwt: 'nope' }],
    }

    const saved = await saveOfflineScorecard('match-alpha', poisonedInput)
    assert.ok(saved)
    assert.equal(saved.snapshotVersion, SNAPSHOT_VERSION)
    assert.equal(saved.source, 'offline_snapshot')
    assert.equal(saved.lastSyncedAt, '2026-12-28T00:00:00.000Z')

    const serialized = JSON.stringify(saved)
    assert.ok(!serialized.includes('eyJhbGciOi'))
    assert.ok(!serialized.includes('private@example.com'))
    assert.ok(!serialized.includes('private chat'))
    assert.ok(!serialized.includes('predictions'))
    assert.ok(!serialized.includes('secretAdminFlag'))
    assert.ok(!serialized.includes('leak@example.com'))
    assert.ok(!serialized.includes('jwt'))

    // Match separation
    const beta = await loadOfflineScorecard('match-beta')
    assert.equal(beta, null)

    const alpha = await loadOfflineScorecard('match-alpha')
    assert.equal(alpha.match.id, 'match-alpha')
    assert.equal(alpha.scoreboard.innings[0].runs, 180)
    assert.deepEqual(await listOfflineScorecardIds(), ['match-alpha'])

    // Failed/invalid refresh does NOT overwrite the valid snapshot!
    const badUpdate = await saveOfflineScorecard('match-alpha', { match: null, scoreboard: null })
    assert.equal(badUpdate, null)
    const stillValid = await loadOfflineScorecard('match-alpha')
    assert.equal(stillValid.scoreboard.innings[0].runs, 180)

    // Mismatched matchId rejected
    assert.equal(buildPublicScorecardSnapshot('wrong-id', poisonedInput), null)

    await clearAllOfflineScorecards()
    assert.deepEqual(await listOfflineScorecardIds(), [])
  })
})
