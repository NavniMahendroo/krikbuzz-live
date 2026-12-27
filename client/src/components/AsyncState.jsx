export function LoadingSkeleton({ count = 3, label = 'Loading matches' }) {
  return (
    <div role="status" aria-live="polite" aria-label={label}>
      <span className="sr-only">{label}…</span>
      <div className="skeleton-grid">
        {Array.from({ length: count }, (_, idx) => (
          <div key={idx} className="skeleton-card" aria-hidden="true" />
        ))}
      </div>
    </div>
  )
}

export function EmptyState({ title, body, action }) {
  return (
    <div className="state-panel" role="status">
      <h2 className="state-title">{title}</h2>
      {body ? <p className="state-body">{body}</p> : null}
      {action ? <div>{action}</div> : null}
    </div>
  )
}

export function ErrorState({ title = 'Unable to load content', message, onRetry }) {
  return (
    <div className="state-panel" role="alert">
      <h2 className="state-title">{title}</h2>
      {message ? <p className="state-body">{message}</p> : null}
      {onRetry ? (
        <button type="button" className="btn btn-primary" onClick={onRetry}>
          Try again
        </button>
      ) : null}
    </div>
  )
}
