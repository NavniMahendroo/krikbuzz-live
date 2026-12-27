import { useCallback, useRef, useState } from 'react'
import { matchesApi } from '../../lib/api.js'
import { navigate } from '../../lib/router.js'
import { EmptyState, ErrorState, LoadingSkeleton } from '../AsyncState.jsx'
import { RoleBadge } from '../StatusPill.jsx'

const MAX_CHAT_LENGTH = 500

function hasDisallowedControlChar(value) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 8 || code === 11 || code === 12 || (code >= 14 && code <= 31) || code === 127) {
      return true
    }
  }
  return false
}

function formatMessageTime(isoString) {
  if (!isoString || typeof isoString !== 'string') return ''
  const date = new Date(isoString)
  if (Number.isNaN(date.getTime())) return ''
  return new Intl.DateTimeFormat(undefined, {
    hour: '2-digit',
    minute: '2-digit',
  }).format(date)
}

function formatCategoryLabel(category) {
  if (!category || category === 'other') return ''
  return category.replace(/_/g, ' ')
}

function formatChatError(err) {
  const status = err?.status ?? 0
  if (status === 422) {
    const cat = formatCategoryLabel(err?.category)
    return cat
      ? `Message rejected by moderation (${cat}). Please keep chat respectful.`
      : err?.message || 'Message rejected by moderation. Please keep chat respectful.'
  }
  if (status === 429) {
    const wait =
      Number.isFinite(err?.retryAfterSeconds) && err.retryAfterSeconds > 0
        ? ` Please wait about ${err.retryAfterSeconds} second${err.retryAfterSeconds === 1 ? '' : 's'}.`
        : ''
    return `${err?.message || 'Too many chat messages (maximum 5 per 10 seconds).'}${wait}`
  }
  if (status === 503) {
    return (
      err?.message ||
      'Chat moderation is temporarily unavailable. Messages are paused until moderation recovers.'
    )
  }
  if (status === 401) {
    return err?.message || 'Please sign in to send chat messages.'
  }
  if (status === 400) {
    return err?.message || `Enter a message between 1 and ${MAX_CHAT_LENGTH} characters.`
  }
  return err?.message || 'Unable to send your message. It was not automatically retried.'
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

export function ChatPanel({
  matchId,
  user,
  token,
  messages,
  hasMoreOlder,
  loadingOlder,
  status,
  errorMessage,
  isRefreshing,
  onRetry,
  onRefresh,
  onLoadOlder,
  onMessageCreated,
  onMessageDeleted,
}) {
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const [sendError, setSendError] = useState('')
  const [sendNotice, setSendNotice] = useState('')
  const [deletingId, setDeletingId] = useState(null)
  const [deleteError, setDeleteError] = useState('')
  const sendInFlightRef = useRef(false)
  const deleteInFlightRef = useRef(false)

  const trimmed = text.trim()
  const charCount = trimmed.length
  const hasControlChars = hasDisallowedControlChar(text)
  const isOverLimit = charCount > MAX_CHAT_LENGTH
  const canSend =
    Boolean(user && token) &&
    trimmed.length >= 1 &&
    !isOverLimit &&
    !hasControlChars &&
    !sending

  const isAdmin = user?.role === 'admin' && Boolean(token)

  const submitMessage = useCallback(async () => {
    if (!canSend || sendInFlightRef.current) return

    sendInFlightRef.current = true
    setSending(true)
    setSendError('')
    setSendNotice('')

    try {
      const res = await matchesApi.sendChat(matchId, { text: trimmed }, { token })
      setText('')
      setSendNotice('Message sent.')
      if (res?.message && typeof onMessageCreated === 'function') {
        onMessageCreated(res.message)
      }
    } catch (err) {
      setSendError(formatChatError(err))
    } finally {
      sendInFlightRef.current = false
      setSending(false)
    }
  }, [canSend, matchId, onMessageCreated, token, trimmed])

  const handleSubmit = (event) => {
    event.preventDefault()
    submitMessage()
  }

  const handleKeyDown = (event) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      submitMessage()
    }
  }

  const handleDelete = async (messageId) => {
    if (!isAdmin || deleteInFlightRef.current || deletingId !== null) return
    deleteInFlightRef.current = true
    setDeletingId(messageId)
    setDeleteError('')

    try {
      await matchesApi.deleteChat(matchId, messageId, { token })
      if (typeof onMessageDeleted === 'function') {
        onMessageDeleted(messageId)
      }
    } catch (err) {
      setDeleteError(err?.message || 'Could not remove message.')
    } finally {
      deleteInFlightRef.current = false
      setDeletingId(null)
    }
  }

  const isBusy = status === 'loading' || isRefreshing

  return (
    <section className="card chat-panel" aria-label="Match chat" aria-busy={isBusy}>
      <div className="analytics-card-header">
        <div>
          <p className="page-kicker">Moderated Community</p>
          <h2 className="analytics-card-title">Live Chat</h2>
        </div>
        <div className="lb-card-actions">
          <span className="pill pill-simulated">AI moderated · 5 / 10s</span>
          <button
            type="button"
            className="btn btn-sm"
            onClick={onRefresh}
            disabled={isBusy}
            aria-busy={isBusy}
          >
            {isBusy ? (status === 'loading' ? 'Loading…' : 'Refreshing…') : 'Refresh'}
          </button>
        </div>
      </div>

      <p className="analytics-note">
        Messages are checked server-side before posting. If moderation is unavailable, new
        messages pause automatically to keep the chat safe.
      </p>

      {deleteError ? (
        <div className="alert alert-error" role="alert">
          {deleteError}
        </div>
      ) : null}

      {errorMessage && status === 'ready' ? (
        <div className="alert alert-error" role="alert">
          {errorMessage}
        </div>
      ) : null}

      {status === 'loading' || status === 'idle' ? (
        <LoadingSkeleton count={2} label="Loading chat history" />
      ) : status === 'error' ? (
        <ErrorState
          title="Could not load chat"
          message={errorMessage || 'Unable to load chat messages for this match.'}
          onRetry={onRetry}
        />
      ) : (
        <div className="chat-history-wrap">
          {hasMoreOlder ? (
            <div className="chat-older-row">
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={onLoadOlder}
                disabled={loadingOlder}
                aria-busy={loadingOlder}
              >
                {loadingOlder ? 'Loading older messages…' : 'Load older messages'}
              </button>
            </div>
          ) : null}

          {messages.length === 0 ? (
            <EmptyState
              title="No messages yet"
              body="Start the matchday conversation with a respectful comment."
            />
          ) : (
            <ol
              className="chat-list"
              aria-label="Chat messages"
              aria-live="off"
              aria-relevant="additions"
            >
              {messages.map((msg) => {
                const isDeleted = msg.status === 'deleted'
                const timeText = formatMessageTime(msg.createdAt)
                const isSelf = Boolean(user && msg.userId === user.id)
                const isDeletingThis = deletingId === msg.id

                return (
                  <li
                    key={msg.id}
                    className={`chat-message${isSelf ? ' is-self' : ''}${isDeleted ? ' is-deleted' : ''}`}
                  >
                    <div className="chat-message-header">
                      <div className="chat-author-group">
                        <strong className="chat-author-name">{msg.authorName || 'Fan'}</strong>
                        {msg.authorRole === 'admin' ? <RoleBadge role="admin" /> : null}
                        {isSelf && !isDeleted ? <span className="pill pill-role">You</span> : null}
                      </div>
                      <div className="chat-meta-actions">
                        {timeText ? (
                          <time className="chat-timestamp" dateTime={msg.createdAt}>
                            {timeText}
                          </time>
                        ) : null}
                        {isAdmin && !isDeleted ? (
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm chat-delete-btn"
                            disabled={deletingId !== null}
                            aria-busy={isDeletingThis}
                            aria-label={`Delete message by ${msg.authorName || 'user'}`}
                            onClick={() => handleDelete(msg.id)}
                          >
                            {isDeletingThis ? 'Removing…' : 'Delete'}
                          </button>
                        ) : null}
                      </div>
                    </div>

                    <p className="chat-message-text">
                      {isDeleted ? 'Message removed by moderator.' : msg.text}
                    </p>
                  </li>
                )
              })}
            </ol>
          )}
        </div>
      )}

      <div className="sr-only" role="status" aria-live="polite">
        {sendNotice}
      </div>

      {!user || !token ? (
        <div className="chat-signin-box">
          <p className="state-body">Sign in to post messages in match chat.</p>
          <a href="/auth" className="btn btn-primary btn-sm" onClick={handleAuthLinkClick}>
            Sign in
          </a>
        </div>
      ) : (
        <form className="chat-composer" onSubmit={handleSubmit} noValidate>
          {sendError ? (
            <div className="alert alert-error" role="alert">
              {sendError}
            </div>
          ) : null}

          <div className="field">
            <div className="ask-label-row">
              <label htmlFor="chat-message-input">Send a message</label>
              <span
                className={`ask-char-count${isOverLimit ? ' is-over' : ''}`}
                aria-live="polite"
              >
                {charCount}/{MAX_CHAT_LENGTH}
              </span>
            </div>
            <textarea
              id="chat-message-input"
              name="text"
              rows={2}
              value={text}
              disabled={sending}
              onChange={(e) => {
                setText(e.target.value)
                if (sendError) setSendError('')
                if (sendNotice) setSendNotice('')
              }}
              onKeyDown={handleKeyDown}
              placeholder="Share your thoughts on the match…"
              aria-invalid={Boolean(isOverLimit || hasControlChars)}
              aria-describedby="chat-composer-hint"
            />
            <p id="chat-composer-hint" className="field-hint">
              Up to {MAX_CHAT_LENGTH} characters. Press Enter to send, Shift+Enter for a new line.
            </p>
            {hasControlChars ? (
              <p className="field-error">Remove unsupported control characters before sending.</p>
            ) : null}
          </div>

          <div className="ask-actions">
            <button
              type="submit"
              className="btn btn-primary btn-sm"
              disabled={!canSend}
              aria-busy={sending}
            >
              {sending ? 'Checking & sending…' : 'Send message'}
            </button>
          </div>
        </form>
      )}
    </section>
  )
}
