export function StatusPill({ status }) {
  const normalized = String(status || '').toLowerCase()

  if (normalized === 'live') {
    return (
      <span className="pill pill-live">
        <span className="pill-dot" aria-hidden="true" />
        Live
      </span>
    )
  }

  if (normalized === 'upcoming') {
    return <span className="pill pill-upcoming">Upcoming</span>
  }

  if (normalized === 'completed') {
    return <span className="pill pill-completed">Completed</span>
  }

  return <span className="pill pill-simulated">{status || 'Scheduled'}</span>
}

export function SimulatedBadge({ label }) {
  return (
    <span className="pill pill-simulated" title={label || 'Simulated demo match'}>
      Simulated
    </span>
  )
}

export function RoleBadge({ role }) {
  if (!role) return null
  return <span className="pill pill-role">{role}</span>
}
