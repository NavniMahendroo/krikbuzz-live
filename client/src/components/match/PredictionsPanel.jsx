import { useEffect, useMemo, useRef, useState } from 'react'
import { matchesApi } from '../../lib/api.js'
import { navigate } from '../../lib/router.js'
import { EmptyState, ErrorState, LoadingSkeleton } from '../AsyncState.jsx'

const BUCKET_OPTIONS = [
  { value: '0-5', label: '0–5 runs', hint: 'Quiet over' },
  { value: '6-10', label: '6–10 runs', hint: 'Steady over' },
  { value: '11+', label: '11+ runs', hint: 'Big over' },
]

function formatBucketDisplay(bucket) {
  if (bucket === '0-5') return '0–5'
  if (bucket === '6-10') return '6–10'
  return bucket || '—'
}

function getPredictionStatusMeta(status) {
  switch (status) {
    case 'pending':
      return { label: '○ Pending', className: 'pill pill-upcoming' }
    case 'locked':
      return { label: '⊘ Locked', className: 'pill pill-estimate' }
    case 'settled':
      return { label: '✓ Settled', className: 'pill pill-completed' }
    case 'void':
      return { label: '— Void', className: 'pill pill-simulated' }
    default:
      return { label: status || 'Unknown', className: 'pill pill-simulated' }
  }
}

function formatPoints(prediction) {
  if (prediction.status !== 'settled' || !Number.isFinite(prediction.pointsAwarded)) {
    return '—'
  }
  if (prediction.pointsAwarded > 0) return `+${prediction.pointsAwarded}`
  return '0'
}

function formatPredictionError(err) {
  const status = err?.status ?? 0
  if (status === 400) {
    return err?.message || 'Invalid prediction selection. Check innings, over, and bucket.'
  }
  if (status === 401) {
    return err?.message || 'Please sign in as a fan to submit predictions.'
  }
  if (status === 403) {
    return err?.message || 'Only fan accounts can submit over predictions.'
  }
  if (status === 404) {
    return err?.message || 'This match or innings could not be found.'
  }
  if (status === 409) {
    return `${err?.message || 'This over is no longer eligible for prediction.'} Refreshing your predictions…`
  }
  if (status === 429) {
    const wait =
      Number.isFinite(err?.retryAfterSeconds) && err.retryAfterSeconds > 0
        ? ` Please wait about ${err.retryAfterSeconds} second${err.retryAfterSeconds === 1 ? '' : 's'}.`
        : ''
    return `${err?.message || 'Too many requests.'}${wait}`
  }
  return (
    err?.message ||
    'Could not submit prediction. Your selection was preserved—refresh before trying again.'
  )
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

export function PredictionsPanel({
  match,
  scoreboard,
  balls,
  user,
  token,
  authLoading,
  predictionsData,
  status,
  isRefreshing = false,
  errorMessage,
  onRetry,
  onPredictionCreated,
  onRefresh,
  onManualRefresh,
}) {
  const totalOvers = Number.isInteger(match.totalOvers) && match.totalOvers > 0 ? match.totalOvers : 20
  const inningsList = useMemo(
    () => (Array.isArray(scoreboard?.innings) ? scoreboard.innings : []),
    [scoreboard],
  )
  const predictions = useMemo(
    () => (Array.isArray(predictionsData?.predictions) ? predictionsData.predictions : []),
    [predictionsData],
  )
  const summary = predictionsData?.summary ?? null

  // Authoritative started-over set derived from ALL persisted deliveries (including illegal wides/no-balls)
  const startedOversSet = useMemo(() => {
    const set = new Set()
    for (const ball of Array.isArray(balls) ? balls : []) {
      if (Number.isInteger(ball?.inningsNumber) && Number.isInteger(ball?.overNumber)) {
        set.add(`${ball.inningsNumber}-${ball.overNumber}`)
      }
    }
    return set
  }, [balls])

  const predictedOversSet = useMemo(() => {
    const set = new Set()
    for (const p of predictions) {
      if (Number.isInteger(p?.innings) && Number.isInteger(p?.over)) {
        set.add(`${p.innings}-${p.over}`)
      }
    }
    return set
  }, [predictions])

  const inningsStatusByNumber = useMemo(() => {
    const map = new Map()
    for (const inn of inningsList) {
      if (Number.isInteger(inn?.inningsNumber)) {
        map.set(inn.inningsNumber, inn.status)
      }
    }
    return map
  }, [inningsList])

  const availableInnings = useMemo(() => {
    const nums = inningsList
      .map((inn) => inn.inningsNumber)
      .filter((n) => n === 1 || n === 2)
      .sort((a, b) => a - b)
    return nums.length > 0 ? nums : [1, 2]
  }, [inningsList])

  const findNextEligibleOver = (inningsNum) => {
    if (match.status === 'completed') return null
    if (inningsStatusByNumber.get(inningsNum) === 'completed') return null
    for (let ov = 1; ov <= totalOvers; ov += 1) {
      const key = `${inningsNum}-${ov}`
      if (!startedOversSet.has(key) && !predictedOversSet.has(key)) {
        return ov
      }
    }
    return null
  }

  const defaultInnings = useMemo(() => {
    const current = Number.isInteger(scoreboard?.currentInnings) ? scoreboard.currentInnings : 1
    if (availableInnings.includes(current) && inningsStatusByNumber.get(current) !== 'completed') {
      return current
    }
    const firstOpen = availableInnings.find((n) => inningsStatusByNumber.get(n) !== 'completed')
    return firstOpen ?? availableInnings[0] ?? 1
  }, [availableInnings, inningsStatusByNumber, scoreboard])

  const [selectedInnings, setSelectedInnings] = useState(null)
  const [selectedOver, setSelectedOver] = useState(null)
  const [bucket, setBucket] = useState('6-10')
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState('')
  const [submitSuccess, setSubmitSuccess] = useState('')

  const inFlightRef = useRef(false)
  const submitAbortRef = useRef(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      submitAbortRef.current?.abort()
      submitAbortRef.current = null
      inFlightRef.current = false
    }
  }, [match.id, user?.id])

  const effectiveInnings =
    selectedInnings !== null && availableInnings.includes(selectedInnings)
      ? selectedInnings
      : defaultInnings

  const firstEligibleInSelected = findNextEligibleOver(effectiveInnings)
  const effectiveOver =
    selectedOver !== null && selectedOver >= 1 && selectedOver <= totalOvers
      ? selectedOver
      : (firstEligibleInSelected ?? 1)

  const selectedKey = `${effectiveInnings}-${effectiveOver}`
  const isMatchCompleted = match.status === 'completed'
  const isInningsCompleted = inningsStatusByNumber.get(effectiveInnings) === 'completed'
  const isOverStarted = startedOversSet.has(selectedKey)
  const isDuplicateOver = predictedOversSet.has(selectedKey)
  const isSelectionEligible =
    !isMatchCompleted &&
    !isInningsCompleted &&
    !isOverStarted &&
    !isDuplicateOver &&
    effectiveOver >= 1 &&
    effectiveOver <= totalOvers &&
    BUCKET_OPTIONS.some((opt) => opt.value === bucket)

  const ineligibilityReason = isMatchCompleted
    ? 'This match is completed. Predictions are closed.'
    : isInningsCompleted
      ? `Innings ${effectiveInnings} is already completed.`
      : isOverStarted
        ? `Over ${effectiveOver} of innings ${effectiveInnings} has already started.`
        : isDuplicateOver
          ? `You already submitted a prediction for innings ${effectiveInnings}, over ${effectiveOver}.`
          : null

  const handleSubmit = async (event) => {
    event.preventDefault()
    if (inFlightRef.current || submitting || !isSelectionEligible || !token) return

    submitAbortRef.current?.abort()
    const controller = new AbortController()
    submitAbortRef.current = controller
    inFlightRef.current = true
    setSubmitting(true)
    setSubmitError('')
    setSubmitSuccess('')

    try {
      const res = await matchesApi.submitPrediction(
        match.id,
        {
          innings: effectiveInnings,
          over: effectiveOver,
          bucket,
        },
        { token, signal: controller.signal },
      )
      if (!mountedRef.current || submitAbortRef.current !== controller) return
      const created = res?.prediction
      setSubmitSuccess(
        `Saved prediction for Innings ${effectiveInnings}, Over ${effectiveOver}: ${formatBucketDisplay(bucket)} runs.`,
      )
      // Move selection forward to the next open over after confirmed save
      const nextOpenAfterSave = (() => {
        for (let ov = 1; ov <= totalOvers; ov += 1) {
          if (ov === effectiveOver) continue
          const k = `${effectiveInnings}-${ov}`
          if (!startedOversSet.has(k) && !predictedOversSet.has(k)) {
            return ov
          }
        }
        return null
      })()
      if (nextOpenAfterSave !== null) {
        setSelectedOver(nextOpenAfterSave)
      }
      if (created && typeof onPredictionCreated === 'function') {
        onPredictionCreated(created)
      } else if (typeof onRefresh === 'function') {
        onRefresh()
      }
    } catch (err) {
      if (
        !mountedRef.current ||
        err?.name === 'AbortError' ||
        submitAbortRef.current !== controller
      ) {
        return
      }
      setSubmitError(formatPredictionError(err))
      // On 409 conflict, refresh authoritative predictions state without resubmitting
      if (err?.status === 409 && typeof onRefresh === 'function') {
        onRefresh()
      }
    } finally {
      if (submitAbortRef.current === controller) {
        submitAbortRef.current = null
        inFlightRef.current = false
        if (mountedRef.current) {
          setSubmitting(false)
        }
      }
    }
  }

  if (authLoading) {
    return (
      <section className="card pred-panel" aria-live="polite">
        <h2 className="analytics-card-title">Predictions</h2>
        <p className="state-body">Checking your account session…</p>
      </section>
    )
  }

  if (!user || !token) {
    return (
      <section className="card pred-panel" aria-label="Over predictions">
        <div className="analytics-card-header">
          <div>
            <p className="page-kicker">Fan Game</p>
            <h2 className="analytics-card-title">Over-Run Predictions</h2>
          </div>
          <span className="pill pill-simulated">Fan only</span>
        </div>
        <EmptyState
          title="Sign in to make predictions"
          body="Predict the run range (0–5, 6–10, or 11+) before an over starts to earn points and build exact-hit streaks."
          action={
            <a href="/auth" className="btn btn-primary" onClick={handleAuthLinkClick}>
              Sign in or create fan account
            </a>
          }
        />
      </section>
    )
  }

  if (user.role !== 'fan') {
    return (
      <section className="card pred-panel" aria-label="Over predictions">
        <div className="analytics-card-header">
          <div>
            <p className="page-kicker">Fan Game</p>
            <h2 className="analytics-card-title">Over-Run Predictions</h2>
          </div>
          <span className="pill pill-role">{user.role}</span>
        </div>
        <p className="alert alert-info">
          Predictions are available only to fan accounts. Your account ({user.role}) cannot
          submit predictions or appear on the public leaderboard.
        </p>
      </section>
    )
  }

  if (status === 'loading' || status === 'idle') {
    return <LoadingSkeleton count={2} label="Loading predictions" />
  }

  if (status === 'error') {
    return (
      <ErrorState
        title="Could not load predictions"
        message={errorMessage || 'Unable to load your predictions for this match.'}
        onRetry={onRetry}
      />
    )
  }

  const orderedPredictions = [...predictions].sort((a, b) => {
    if (a.innings !== b.innings) return a.innings - b.innings
    return a.over - b.over
  })

  return (
    <div className="pred-stack">
      <section className="card pred-panel" aria-label="Your prediction summary">
        <div className="analytics-card-header">
          <div>
            <p className="page-kicker">Match Summary</p>
            <h2 className="analytics-card-title">Your Predictions</h2>
          </div>
          <span className="pill pill-simulated">Exact 10 · Adjacent 3 · Miss 0</span>
        </div>

        <dl className="pred-summary-grid">
          <div>
            <dt>Points</dt>
            <dd>{summary?.totalPoints ?? 0}</dd>
          </div>
          <div>
            <dt>Exact Hits</dt>
            <dd>{summary?.exactCount ?? 0}</dd>
          </div>
          <div>
            <dt>Current Streak</dt>
            <dd>{summary?.currentStreak ?? 0}</dd>
          </div>
          <div>
            <dt>Best Streak</dt>
            <dd>{summary?.bestStreak ?? 0}</dd>
          </div>
          <div>
            <dt>Pending</dt>
            <dd>{summary?.pendingCount ?? 0}</dd>
          </div>
          <div>
            <dt>Locked</dt>
            <dd>{summary?.lockedCount ?? 0}</dd>
          </div>
          <div>
            <dt>Void</dt>
            <dd>{summary?.voidCount ?? 0}</dd>
          </div>
        </dl>

        <p className="analytics-note">
          Streaks count consecutive exact (10-point) settled predictions. Pending, locked,
          void, and skipped overs neither extend nor break your streak.
        </p>
      </section>

      {isMatchCompleted ? (
        <section className="card pred-panel">
          <p className="alert alert-info">
            This match is completed, so new predictions are closed. Review your settled and
            void predictions below.
          </p>
        </section>
      ) : (
        <section className="card pred-panel" aria-label="Submit an over prediction">
          <div className="analytics-card-header">
            <div>
              <p className="page-kicker">Pick An Over</p>
              <h2 className="analytics-card-title">Predict Runs</h2>
            </div>
          </div>

          <p className="analytics-note">
            Predictions cannot be changed after submission and lock when the first delivery of
            the over starts (including illegal deliveries such as wides or no-balls).
          </p>

          <form className="pred-form" onSubmit={handleSubmit} noValidate>
            {submitError ? (
              <div className="alert alert-error" role="alert">
                {submitError}
              </div>
            ) : null}

            {submitSuccess ? (
              <p className="alert alert-info" role="status">
                {submitSuccess}
              </p>
            ) : null}

            <div className="pred-select-row">
              <div className="field">
                <label htmlFor="pred-innings">Innings</label>
                <select
                  id="pred-innings"
                  value={effectiveInnings}
                  disabled={submitting}
                  onChange={(e) => {
                    const nextInn = Number(e.target.value)
                    setSelectedInnings(nextInn)
                    setSelectedOver(findNextEligibleOver(nextInn))
                    setSubmitError('')
                    setSubmitSuccess('')
                  }}
                >
                  {availableInnings.map((innNum) => {
                    const innDone = inningsStatusByNumber.get(innNum) === 'completed'
                    return (
                      <option key={innNum} value={innNum} disabled={innDone}>
                        Innings {innNum}
                        {innDone ? ' (completed)' : ''}
                      </option>
                    )
                  })}
                </select>
              </div>

              <div className="field">
                <label htmlFor="pred-over">Over</label>
                <select
                  id="pred-over"
                  value={effectiveOver}
                  disabled={submitting || isInningsCompleted}
                  onChange={(e) => {
                    setSelectedOver(Number(e.target.value))
                    setSubmitError('')
                    setSubmitSuccess('')
                  }}
                >
                  {Array.from({ length: totalOvers }, (_, idx) => {
                    const ov = idx + 1
                    const key = `${effectiveInnings}-${ov}`
                    const started = startedOversSet.has(key)
                    const predicted = predictedOversSet.has(key)
                    const suffix = started
                      ? ' (started)'
                      : predicted
                        ? ' (predicted)'
                        : ''
                    return (
                      <option key={ov} value={ov} disabled={started || predicted}>
                        Over {ov}
                        {suffix}
                      </option>
                    )
                  })}
                </select>
              </div>
            </div>

            <fieldset className="pred-buckets" disabled={submitting}>
              <legend className="pred-legend">Total runs in over (incl. extras)</legend>
              <div className="pred-bucket-grid">
                {BUCKET_OPTIONS.map((opt) => {
                  const checked = bucket === opt.value
                  return (
                    <label
                      key={opt.value}
                      className={`pred-bucket-option${checked ? ' is-selected' : ''}`}
                    >
                      <input
                        type="radio"
                        name="prediction-bucket"
                        value={opt.value}
                        checked={checked}
                        onChange={() => setBucket(opt.value)}
                      />
                      <span className="pred-bucket-label">{opt.label}</span>
                      <span className="pred-bucket-hint">{opt.hint}</span>
                    </label>
                  )
                })}
              </div>
            </fieldset>

            {ineligibilityReason ? (
              <p className="field-hint">{ineligibilityReason}</p>
            ) : null}

            <button
              type="submit"
              className="btn btn-primary"
              disabled={submitting || !isSelectionEligible}
            >
              {submitting
                ? 'Saving prediction…'
                : `Submit prediction (${formatBucketDisplay(bucket)})`}
            </button>
          </form>
        </section>
      )}

      <section className="card pred-panel" aria-label="Prediction history">
        <div className="analytics-card-header">
          <h2 className="analytics-card-title">History ({orderedPredictions.length})</h2>
          {onManualRefresh || onRefresh ? (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={isRefreshing}
              aria-busy={isRefreshing}
              onClick={onManualRefresh || onRefresh}
            >
              {isRefreshing ? 'Refreshing…' : 'Refresh'}
            </button>
          ) : null}
        </div>

        {errorMessage ? (
          <div className="alert alert-error" role="alert">
            {errorMessage}
          </div>
        ) : null}

        {orderedPredictions.length === 0 ? (
          <EmptyState
            title="No predictions yet"
            body="Pick an upcoming over above to record your first prediction for this match."
          />
        ) : (
          <div className="table-scroll">
            <table className="sc-table">
              <thead>
                <tr>
                  <th scope="col">Innings / Over</th>
                  <th scope="col">Your Pick</th>
                  <th scope="col">Status</th>
                  <th scope="col">Actual</th>
                  <th scope="col" className="num">
                    Points
                  </th>
                </tr>
              </thead>
              <tbody>
                {orderedPredictions.map((pred) => {
                  const statusMeta = getPredictionStatusMeta(pred.status)
                  const actualText =
                    pred.status === 'settled' && Number.isFinite(pred.actualRuns)
                      ? `${pred.actualRuns} runs (${formatBucketDisplay(pred.actualBucket)})`
                      : pred.status === 'void'
                        ? 'Innings ended'
                        : '—'
                  return (
                    <tr key={pred.id ?? `${pred.innings}-${pred.over}`}>
                      <td className="sc-player-name">
                        Inn {pred.innings} · Ov {pred.over}
                      </td>
                      <td>{formatBucketDisplay(pred.bucket)}</td>
                      <td>
                        <span className={statusMeta.className}>{statusMeta.label}</span>
                      </td>
                      <td>{actualText}</td>
                      <td className="num sc-strong">{formatPoints(pred)}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  )
}
