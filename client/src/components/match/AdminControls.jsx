import { useRef, useState } from 'react'
import { matchesApi } from '../../lib/api.js'

const WICKET_OPTIONS = [
  { value: 'bowled', label: 'Bowled' },
  { value: 'caught', label: 'Caught' },
  { value: 'lbw', label: 'LBW' },
  { value: 'run_out', label: 'Run out' },
  { value: 'stumped', label: 'Stumped' },
  { value: 'hit_wicket', label: 'Hit wicket' },
]

const WIDE_ALLOWED_WICKETS = new Set(['stumped', 'run_out', 'hit_wicket'])

function getAllowedWicketOptions({ isFreeHit, extraType }) {
  if (isFreeHit || extraType === 'no_ball' || extraType === 'bye' || extraType === 'leg_bye') {
    return WICKET_OPTIONS.filter((opt) => opt.value === 'run_out')
  }
  if (extraType === 'wide') {
    return WICKET_OPTIONS.filter((opt) => WIDE_ALLOWED_WICKETS.has(opt.value))
  }
  return WICKET_OPTIONS
}

export function AdminControls({ match, scoreboard, token, onUpdated, onRefresh }) {
  const [tossWinnerSide, setTossWinnerSide] = useState(match.toss?.winnerSide || 'A')
  const [tossDecision, setTossDecision] = useState(match.toss?.decision || 'bat')
  const [showManual, setShowManual] = useState(false)

  const [runsBatter, setRunsBatter] = useState('0')
  const [extraType, setExtraType] = useState('')
  const [runsExtras, setRunsExtras] = useState('0')
  const [isWicket, setIsWicket] = useState(false)
  const [wicketKind, setWicketKind] = useState('bowled')
  const [dismissedSide, setDismissedSide] = useState('striker')
  const [fielderName, setFielderName] = useState('')
  const [commentaryText, setCommentaryText] = useState('')

  const [busy, setBusy] = useState(false)
  const [errorMsg, setErrorMsg] = useState('')
  const [ambiguousError, setAmbiguousError] = useState(false)
  const [successMsg, setSuccessMsg] = useState('')
  const inFlightRef = useRef(false)

  const activeInnings = scoreboard?.innings?.find(
    (inn) => inn.inningsNumber === scoreboard?.currentInnings,
  )
  const isFreeHit = Boolean(activeInnings?.isFreeHit)
  const allowedWicketOptions = getAllowedWicketOptions({ isFreeHit, extraType })
  const effectiveWicketKind = allowedWicketOptions.some((opt) => opt.value === wicketKind)
    ? wicketKind
    : allowedWicketOptions[0].value
  const effectiveDismissedSide = effectiveWicketKind === 'run_out' ? dismissedSide : 'striker'

  const handleExtraChange = (nextExtra) => {
    setExtraType(nextExtra)
    if (nextExtra === '') {
      setRunsExtras('0')
    } else if (nextExtra === 'no_ball') {
      setRunsExtras('1')
    } else {
      setRunsBatter('0')
      setRunsExtras('1')
    }
    const nextAllowed = getAllowedWicketOptions({ isFreeHit, extraType: nextExtra })
    if (!nextAllowed.some((opt) => opt.value === wicketKind)) {
      const normalizedKind = nextAllowed[0].value
      setWicketKind(normalizedKind)
      if (normalizedKind !== 'run_out') {
        setDismissedSide('striker')
      }
    }
  }

  const handleStartMatch = async (event) => {
    event.preventDefault()
    if (inFlightRef.current || busy) return
    inFlightRef.current = true
    setBusy(true)
    setErrorMsg('')
    setAmbiguousError(false)
    setSuccessMsg('')

    try {
      const res = await matchesApi.start(
        match.id,
        { tossWinnerSide, tossDecision },
        token,
      )
      setSuccessMsg('Match started.')
      if (onUpdated) onUpdated(res)
    } catch (err) {
      setErrorMsg(err?.message || 'Could not start the match.')
    } finally {
      inFlightRef.current = false
      setBusy(false)
    }
  }

  const submitSimulation = async (payload, label) => {
    if (inFlightRef.current || busy) return false
    inFlightRef.current = true
    setBusy(true)
    setErrorMsg('')
    setAmbiguousError(false)
    setSuccessMsg('')

    try {
      const res = await matchesApi.simulate(match.id, payload, token)
      setSuccessMsg(label)
      if (onUpdated) onUpdated(res)
      return true
    } catch (err) {
      const isAmbiguous = !err?.status || err.status === 0 || err.status >= 500
      setAmbiguousError(isAmbiguous)
      setErrorMsg(
        err?.message ||
          'Simulation request failed. It was not automatically retried to avoid duplicate balls.',
      )
      return false
    } finally {
      inFlightRef.current = false
      setBusy(false)
    }
  }

  const handleManualSubmit = async (event) => {
    event.preventDefault()
    const payload = {
      mode: 'manual',
      runsBatter: Number(runsBatter),
      extraType: extraType === '' ? null : extraType,
      runsExtras: extraType === 'no_ball' ? 1 : Number(runsExtras),
      isWicket,
    }
    if (isWicket) {
      payload.wicketKind = effectiveWicketKind
      payload.dismissedSide = effectiveDismissedSide
      if (fielderName.trim()) {
        payload.fielderName = fielderName.trim()
      }
    }
    if (commentaryText.trim()) {
      payload.commentaryText = commentaryText.trim()
    }
    const ok = await submitSimulation(payload, 'Delivery recorded.')
    if (ok) {
      setFielderName('')
      setCommentaryText('')
    }
  }

  if (match.status === 'completed') {
    return null
  }

  return (
    <section className="card admin-panel" aria-label="Admin simulation controls">
      <div className="admin-panel-header">
        <div>
          <p className="page-kicker">Admin Controls</p>
          <h2 className="admin-panel-title">
            {match.status === 'upcoming' ? 'Start Simulated Match' : 'Simulate Deliveries'}
          </h2>
        </div>
        {match.isSimulated ? (
          <span className="pill pill-simulated">Simulated Demo</span>
        ) : null}
      </div>

      {errorMsg ? (
        <div className="alert alert-error" role="alert">
          <p>{errorMsg}</p>
          {ambiguousError ? (
            <p className="admin-alert-note">
              This request was NOT automatically retried because simulation is non-idempotent.
              Refresh the match before sending another ball.
            </p>
          ) : null}
          {onRefresh ? (
            <button
              type="button"
              className="btn btn-sm admin-refresh-btn"
              onClick={onRefresh}
              disabled={busy}
            >
              Refresh match state
            </button>
          ) : null}
        </div>
      ) : null}

      {successMsg ? (
        <p className="alert alert-info" role="status">
          {successMsg}
        </p>
      ) : null}

      {match.status === 'upcoming' ? (
        <form className="admin-inline-form" onSubmit={handleStartMatch}>
          <div className="field">
            <label htmlFor="admin-toss-winner">Toss winner</label>
            <select
              id="admin-toss-winner"
              value={tossWinnerSide}
              onChange={(e) => setTossWinnerSide(e.target.value)}
            >
              <option value="A">{match.teamA?.name || 'Team A'}</option>
              <option value="B">{match.teamB?.name || 'Team B'}</option>
            </select>
          </div>
          <div className="field">
            <label htmlFor="admin-toss-decision">Decision</label>
            <select
              id="admin-toss-decision"
              value={tossDecision}
              onChange={(e) => setTossDecision(e.target.value)}
            >
              <option value="bat">Bat first</option>
              <option value="bowl">Bowl first</option>
            </select>
          </div>
          <button type="submit" className="btn btn-primary" disabled={busy}>
            {busy ? 'Starting…' : 'Start match'}
          </button>
        </form>
      ) : (
        <div className="form-stack">
          <div className="admin-action-row">
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy}
              onClick={() => submitSimulation({ mode: 'random' }, 'Simulated ball recorded.')}
            >
              {busy ? 'Recording…' : 'Simulate random ball'}
            </button>
            <button
              type="button"
              className="btn btn-ghost"
              aria-expanded={showManual}
              onClick={() => setShowManual((prev) => !prev)}
            >
              {showManual ? 'Hide manual ball' : 'Manual ball'}
            </button>
            {isFreeHit ? (
              <span className="pill pill-free-hit">Free hit: run out only</span>
            ) : null}
          </div>

          {showManual ? (
            <form className="admin-manual-form" onSubmit={handleManualSubmit}>
              <div className="admin-manual-grid">
                <div className="field">
                  <label htmlFor="sim-extra-type">Extra type</label>
                  <select
                    id="sim-extra-type"
                    value={extraType}
                    onChange={(e) => handleExtraChange(e.target.value)}
                  >
                    <option value="">None (legal ball)</option>
                    <option value="wide">Wide</option>
                    <option value="no_ball">No ball</option>
                    <option value="bye">Bye</option>
                    <option value="leg_bye">Leg bye</option>
                  </select>
                </div>

                <div className="field">
                  <label htmlFor="sim-runs-batter">Batter runs</label>
                  <select
                    id="sim-runs-batter"
                    value={runsBatter}
                    disabled={extraType === 'wide' || extraType === 'bye' || extraType === 'leg_bye'}
                    onChange={(e) => setRunsBatter(e.target.value)}
                  >
                    {[0, 1, 2, 3, 4, 5, 6].map((n) => (
                      <option key={n} value={String(n)}>
                        {n}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="field">
                  <label htmlFor="sim-runs-extras">Extra runs</label>
                  <select
                    id="sim-runs-extras"
                    value={extraType === 'no_ball' ? '1' : runsExtras}
                    disabled={extraType === '' || extraType === 'no_ball'}
                    onChange={(e) => setRunsExtras(e.target.value)}
                  >
                    {extraType === '' ? (
                      <option value="0">0</option>
                    ) : extraType === 'no_ball' ? (
                      <option value="1">1 (penalty)</option>
                    ) : (
                      (extraType === 'wide' ? [1, 2, 3, 4, 5] : [1, 2, 3, 4]).map((n) => (
                        <option key={n} value={String(n)}>
                          {n}
                        </option>
                      ))
                    )}
                  </select>
                </div>
              </div>

              <label className="admin-checkbox">
                <input
                  type="checkbox"
                  checked={isWicket}
                  onChange={(e) => {
                    const checked = e.target.checked
                    setIsWicket(checked)
                    if (checked) {
                      setWicketKind(effectiveWicketKind)
                      if (effectiveWicketKind !== 'run_out') {
                        setDismissedSide('striker')
                      }
                    }
                  }}
                />
                <span>Record wicket on this delivery</span>
              </label>

              {isWicket ? (
                <div className="admin-manual-grid">
                  <div className="field">
                    <label htmlFor="sim-wicket-kind">Dismissal kind</label>
                    <select
                      id="sim-wicket-kind"
                      value={effectiveWicketKind}
                      onChange={(e) => {
                        const nextKind = e.target.value
                        setWicketKind(nextKind)
                        if (nextKind !== 'run_out') {
                          setDismissedSide('striker')
                        }
                      }}
                    >
                      {allowedWicketOptions.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="field">
                    <label htmlFor="sim-dismissed-side">Dismissed batter</label>
                    <select
                      id="sim-dismissed-side"
                      value={effectiveDismissedSide}
                      disabled={effectiveWicketKind !== 'run_out'}
                      onChange={(e) => setDismissedSide(e.target.value)}
                    >
                      <option value="striker">Striker</option>
                      <option value="non_striker" disabled={effectiveWicketKind !== 'run_out'}>
                        Non-striker
                      </option>
                    </select>
                  </div>
                  <div className="field">
                    <label htmlFor="sim-fielder">Fielder (optional)</label>
                    <input
                      id="sim-fielder"
                      type="text"
                      maxLength={80}
                      value={fielderName}
                      onChange={(e) => setFielderName(e.target.value)}
                    />
                  </div>
                </div>
              ) : null}

              <div className="field">
                <label htmlFor="sim-commentary">Custom commentary (optional)</label>
                <input
                  id="sim-commentary"
                  type="text"
                  maxLength={500}
                  value={commentaryText}
                  onChange={(e) => setCommentaryText(e.target.value)}
                />
              </div>

              <button type="submit" className="btn btn-primary" disabled={busy}>
                {busy ? 'Recording…' : 'Record manual ball'}
              </button>
            </form>
          ) : null}
        </div>
      )}
    </section>
  )
}
