import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { matchesApi } from '../../lib/api.js'
import { SimulatedBadge } from '../StatusPill.jsx'

const MIN_QUESTION_LEN = 3
const MAX_QUESTION_LEN = 400

function hasDisallowedControlChar(value) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 8 || code === 11 || code === 12 || (code >= 14 && code <= 31) || code === 127) {
      return true
    }
  }
  return false
}

function getSuggestedQuestions(matchStatus) {
  if (matchStatus === 'upcoming') {
    return [
      'What is the venue and format of this match?',
      'What is the pre-match win probability estimate?',
      'What is the current status of this fixture?',
    ]
  }
  if (matchStatus === 'completed') {
    return [
      'What was the final result and target?',
      'Summarize the innings totals and extras.',
      'Which bowlers took wickets in this match?',
    ]
  }
  return [
    'Summarize the current score and run rate.',
    'Which batters and bowlers are currently featured?',
    'What are the latest win probability and momentum estimates?',
  ]
}

function formatGroundedTimestamp(isoString) {
  if (!isoString || typeof isoString !== 'string') return null
  const date = new Date(isoString)
  if (Number.isNaN(date.getTime())) return null
  return new Intl.DateTimeFormat(undefined, {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).format(date)
}

function getBasisMeta(supported, basedOn) {
  if (!supported || basedOn === 'unsupported') {
    return {
      label: 'Unsupported',
      className: 'pill pill-simulated',
      note: 'Stored match data does not include enough information to confirm an answer to this question.',
    }
  }
  if (basedOn === 'facts') {
    return {
      label: 'Supported · Facts',
      className: 'pill pill-completed',
      note: 'Grounded in cited stored match facts. Verify the authoritative evidence below.',
    }
  }
  if (basedOn === 'estimate') {
    return {
      label: 'Supported · Estimate',
      className: 'pill pill-estimate',
      note: 'Based on heuristic model estimates, not confirmed outcomes or guaranteed forecasts.',
    }
  }
  if (basedOn === 'facts_and_estimate') {
    return {
      label: 'Supported · Facts & Estimate',
      className: 'pill pill-role',
      note: 'Combines cited stored match facts with heuristic model estimates.',
    }
  }
  return {
    label: 'Supported',
    className: 'pill pill-simulated',
    note: 'Review the returned citations and server-provided evidence below.',
  }
}

function renderEvidenceValue(value) {
  if (value === null || value === undefined) {
    return <span className="ask-evidence-primitive">null</span>
  }
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return <span className="ask-evidence-primitive">{String(value)}</span>
  }
  let formatted
  try {
    formatted = JSON.stringify(value, null, 2)
  } catch {
    formatted = String(value)
  }
  return <pre className="ask-evidence-json">{formatted}</pre>
}

function formatErrorForStatus(err) {
  const status = err?.status ?? 0
  if (status === 400) {
    return {
      kind: 'validation',
      canRetry: false,
      message: err?.message || 'Enter a valid question between 3 and 400 characters.',
    }
  }
  if (status === 404) {
    return {
      kind: 'not_found',
      canRetry: false,
      message: err?.message || 'This match is no longer available.',
    }
  }
  if (status === 429) {
    const wait =
      Number.isFinite(err?.retryAfterSeconds) && err.retryAfterSeconds > 0
        ? ` Please wait about ${err.retryAfterSeconds} second${err.retryAfterSeconds === 1 ? '' : 's'} before asking again.`
        : ' Please wait a moment before asking again.'
    return {
      kind: 'rate_limit',
      canRetry: false,
      message: `${err?.message || 'Too many Ask Match requests.'}${wait}`,
    }
  }
  if (status === 503) {
    return {
      kind: 'unavailable',
      canRetry: true,
      message:
        err?.message ||
        'Ask Match is temporarily unavailable. Check back shortly or try again manually.',
    }
  }
  return {
    kind: 'network',
    canRetry: true,
    message:
      err?.message ||
      'Unable to reach Ask Match right now. Your question was preserved so you can retry.',
  }
}

export function AskMatchPanel({ match, token }) {
  const [question, setQuestion] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [result, setResult] = useState(null)
  const [lastAskedQuestion, setLastAskedQuestion] = useState('')
  const [errorState, setErrorState] = useState(null)

  const inFlightRef = useRef(false)
  const abortRef = useRef(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      abortRef.current?.abort()
      abortRef.current = null
      inFlightRef.current = false
    }
  }, [match.id])

  const suggestedQuestions = useMemo(
    () => getSuggestedQuestions(match.status),
    [match.status],
  )

  const trimmedQuestion = question.trim()
  const charCount = trimmedQuestion.length
  const hasControlChars = hasDisallowedControlChar(question)
  const isLengthValid = charCount >= MIN_QUESTION_LEN && charCount <= MAX_QUESTION_LEN
  const isFormValid = isLengthValid && !hasControlChars

  const submitQuestion = useCallback(
    async (rawText) => {
      if (inFlightRef.current) return
      const trimmed = String(rawText ?? '').trim()
      if (trimmed.length < MIN_QUESTION_LEN) {
        setErrorState({
          kind: 'validation',
          canRetry: false,
          message: `Question must be at least ${MIN_QUESTION_LEN} characters long.`,
        })
        return
      }
      if (trimmed.length > MAX_QUESTION_LEN) {
        setErrorState({
          kind: 'validation',
          canRetry: false,
          message: `Question must be at most ${MAX_QUESTION_LEN} characters long.`,
        })
        return
      }
      if (hasDisallowedControlChar(rawText)) {
        setErrorState({
          kind: 'validation',
          canRetry: false,
          message: 'Question contains unsupported control characters.',
        })
        return
      }

      abortRef.current?.abort()
      const controller = new AbortController()
      abortRef.current = controller
      inFlightRef.current = true
      setSubmitting(true)
      setErrorState(null)

      try {
        const res = await matchesApi.ask(
          match.id,
          { question: trimmed },
          { token, signal: controller.signal },
        )
        if (!mountedRef.current || abortRef.current !== controller) return
        setResult(res)
        setLastAskedQuestion(trimmed)
      } catch (err) {
        if (
          !mountedRef.current ||
          err?.name === 'AbortError' ||
          abortRef.current !== controller
        ) {
          return
        }
        setErrorState(formatErrorForStatus(err))
      } finally {
        if (abortRef.current === controller) {
          abortRef.current = null
          inFlightRef.current = false
          if (mountedRef.current) {
            setSubmitting(false)
          }
        }
      }
    },
    [match.id, token],
  )

  const handleSubmit = (event) => {
    event.preventDefault()
    submitQuestion(question)
  }

  const handleKeyDown = (event) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      if (isFormValid && !submitting) {
        submitQuestion(question)
      }
    }
  }

  const handleSuggestionClick = (text) => {
    setQuestion(text)
    setErrorState(null)
  }

  const basisMeta = result ? getBasisMeta(Boolean(result.supported), result.basedOn) : null
  const groundedTime = result ? formatGroundedTimestamp(result.groundedAt) : null
  const citations = Array.isArray(result?.citations) ? result.citations : []
  const evidenceMap =
    result?.evidence && typeof result.evidence === 'object' ? result.evidence : {}
  const showSimulated = Boolean(result?.isSimulated ?? match.isSimulated)

  return (
    <section className="card ask-panel" aria-label="Ask Match assistant" aria-busy={submitting}>
      <div className="analytics-card-header">
        <div>
          <p className="page-kicker">Grounded Assistant</p>
          <h2 className="analytics-card-title">Ask Match</h2>
        </div>
        <div className="pill-group">
          {showSimulated ? <SimulatedBadge label={match.simulationLabel} /> : null}
          <span className="pill pill-simulated">10 req / 60s</span>
        </div>
      </div>

      <p className="analytics-note">
        Answers are grounded in stored match data, and heuristic model estimates are labeled
        separately. AI prose is not guaranteed error-free—check the cited server evidence
        below.
      </p>

      <div className="ask-suggestions" role="group" aria-label="Suggested match questions">
        <span className="ask-suggestions-label">Try asking:</span>
        <div className="ask-suggestion-chips">
          {suggestedQuestions.map((prompt) => (
            <button
              key={prompt}
              type="button"
              className="filter-pill ask-chip"
              disabled={submitting}
              onClick={() => handleSuggestionClick(prompt)}
            >
              {prompt}
            </button>
          ))}
        </div>
      </div>

      <form className="ask-form" onSubmit={handleSubmit} noValidate>
        <div className="field">
          <div className="ask-label-row">
            <label htmlFor="ask-match-question">Your question</label>
            <span
              className={`ask-char-count${charCount > MAX_QUESTION_LEN ? ' is-over' : ''}`}
              aria-live="polite"
            >
              {charCount}/{MAX_QUESTION_LEN}
            </span>
          </div>
          <textarea
            id="ask-match-question"
            name="question"
            rows={3}
            value={question}
            disabled={submitting}
            onChange={(e) => {
              setQuestion(e.target.value)
              if (errorState?.kind === 'validation') setErrorState(null)
            }}
            onKeyDown={handleKeyDown}
            placeholder="Ask about the score, wickets, extras, toss, venue, or heuristic estimates…"
            aria-invalid={Boolean(errorState?.kind === 'validation' || hasControlChars)}
            aria-describedby="ask-match-hint"
          />
          <p id="ask-match-hint" className="field-hint">
            3–400 characters. Press Enter to ask, or Shift+Enter for a new line.
            {!token ? ' Sign in for a personal rate-limit allowance.' : ''}
          </p>
          {hasControlChars ? (
            <p className="field-error">Remove unsupported control characters before submitting.</p>
          ) : null}
        </div>

        <div className="ask-actions">
          <button
            type="submit"
            className="btn btn-primary"
            disabled={submitting || !isFormValid}
            aria-busy={submitting}
          >
            {submitting ? 'Asking match data…' : 'Ask Match'}
          </button>
          {question.length > 0 && !submitting ? (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => {
                setQuestion('')
                setErrorState(null)
              }}
            >
              Clear
            </button>
          ) : null}
        </div>
      </form>

      {errorState ? (
        <div className="alert alert-error ask-alert" role="alert">
          <p>{errorState.message}</p>
          {errorState.canRetry && isFormValid && !submitting ? (
            <button
              type="button"
              className="btn btn-sm admin-refresh-btn"
              onClick={() => submitQuestion(question)}
            >
              Retry question
            </button>
          ) : null}
        </div>
      ) : null}

      {submitting ? (
        <div className="ask-loading" role="status" aria-live="polite">
          Querying stored match snapshot and verifying citations…
        </div>
      ) : null}

      {result ? (
        <article className="ask-answer-card" aria-label="Grounded match answer">
          <div className="ask-answer-top">
            <div className="pill-group">
              {basisMeta ? <span className={basisMeta.className}>{basisMeta.label}</span> : null}
              {Number.isSafeInteger(result.lastEventSeq) ? (
                <span className="pill pill-simulated">Seq #{result.lastEventSeq}</span>
              ) : null}
            </div>
            {groundedTime ? (
              <span className="ask-timestamp">Grounded at {groundedTime}</span>
            ) : null}
          </div>

          {lastAskedQuestion ? (
            <p className="ask-question-echo">
              <strong>Q:</strong> {lastAskedQuestion}
            </p>
          ) : null}

          <p className="ask-answer-text">
            {typeof result.answer === 'string' && result.answer.trim()
              ? result.answer
              : 'No answer text was returned.'}
          </p>

          {basisMeta?.note ? <p className="analytics-note">{basisMeta.note}</p> : null}

          {citations.length > 0 ? (
            <details className="analytics-details" open>
              <summary className="analytics-details-summary">
                Citations &amp; server evidence ({citations.length})
              </summary>
              <ul className="ask-citations-list">
                {citations.map((key) => {
                  const hasEvidence = Object.prototype.hasOwnProperty.call(evidenceMap, key)
                  return (
                    <li key={key} className="ask-citation-item">
                      <code className="ask-citation-key">{key}</code>
                      <div className="ask-citation-evidence">
                        {hasEvidence ? (
                          renderEvidenceValue(evidenceMap[key])
                        ) : (
                          <span className="field-hint">
                            No evidence payload returned for this key.
                          </span>
                        )}
                      </div>
                    </li>
                  )
                })}
              </ul>
            </details>
          ) : (
            <p className="field-hint">No citations returned for this response.</p>
          )}
        </article>
      ) : null}
    </section>
  )
}
