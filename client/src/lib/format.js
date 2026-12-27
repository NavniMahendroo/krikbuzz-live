export function formatScheduledTime(isoString) {
  if (!isoString) return 'Time TBD'
  const date = new Date(isoString)
  if (Number.isNaN(date.getTime())) return 'Time TBD'
  return new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date)
}

export function getInningsForSide(inningsSummary, side) {
  if (!Array.isArray(inningsSummary)) return null
  return inningsSummary.find((inn) => inn.battingTeamSide === side) ?? null
}

export function formatInningsScore(innings) {
  if (!innings) return null
  if (innings.status === 'pending' && innings.legalBalls === 0 && innings.runs === 0) {
    return null
  }
  return {
    scoreText: `${innings.runs}/${innings.wickets}`,
    oversText: `(${innings.overs})`,
  }
}
