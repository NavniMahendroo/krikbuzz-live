import { EmptyState } from '../AsyncState.jsx'
import { InningsSummarySection } from './InningsSummarySection.jsx'

function getTeamName(match, side) {
  if (side === 'A') return match.teamA?.name || 'Team A'
  if (side === 'B') return match.teamB?.name || 'Team B'
  return 'Team'
}

export function ScorecardTab({
  match,
  scoreboard,
  players,
  summariesByInnings = null,
  isOfflineSnapshot = false,
}) {
  const inningsList = Array.isArray(scoreboard?.innings) ? scoreboard.innings : []
  const hasAnyPlay = inningsList.some(
    (inn) => inn.legalBalls > 0 || inn.batters.length > 0 || inn.bowlers.length > 0,
  )

  if (inningsList.length === 0 || !hasAnyPlay) {
    return (
      <EmptyState
        title="Scorecard unavailable yet"
        body={
          match.status === 'upcoming'
            ? 'Batting and bowling figures are generated strictly from persisted deliveries once play starts.'
            : 'No batting or bowling figures have been recorded for this match yet.'
        }
      />
    )
  }

  return (
    <div className="scorecard-stack">
      {inningsList.map((inn) => {
        const battingTeamName = getTeamName(match, inn.battingTeamSide)
        const bowlingTeamName = getTeamName(match, inn.bowlingTeamSide)
        const hasInningsData =
          inn.status !== 'pending' || inn.legalBalls > 0 || inn.batters.length > 0

        if (!hasInningsData) {
          return (
            <section key={inn.inningsNumber} className="card scorecard-card">
              <div className="scorecard-header">
                <h2>
                  Innings {inn.inningsNumber} — {battingTeamName}
                </h2>
                <span className="pill pill-upcoming">Yet to bat</span>
              </div>
              <p className="field-hint">
                No deliveries have been bowled in this innings yet.
              </p>
            </section>
          )
        }

        const battedIds = new Set(inn.batters.map((b) => b.playerId))
        const squadBattersYetToBat = Array.isArray(players)
          ? players
              .filter((p) => p.teamSide === inn.battingTeamSide && !battedIds.has(p.id))
              .sort((a, b) => a.battingOrder - b.battingOrder)
          : []

        return (
          <section key={inn.inningsNumber} className="card scorecard-card">
            <div className="scorecard-header">
              <h2>
                Innings {inn.inningsNumber} — {battingTeamName}
              </h2>
              <span className="scorecard-total">
                {inn.runs}/{inn.wickets}{' '}
                <span className="mc-score-overs">
                  ({inn.overs} ov · RR {inn.runRate.toFixed(2)})
                </span>
              </span>
            </div>

            {inn.status === 'completed' ? (
              <InningsSummarySection
                inningsNumber={inn.inningsNumber}
                teamName={battingTeamName}
                summary={summariesByInnings?.[inn.inningsNumber] ?? null}
                isOfflineSnapshot={isOfflineSnapshot}
              />
            ) : null}

            <div className="table-scroll">
              <table className="sc-table">
                <thead>
                  <tr>
                    <th scope="col">Batter</th>
                    <th scope="col" className="num">
                      R
                    </th>
                    <th scope="col" className="num">
                      B
                    </th>
                    <th scope="col" className="num">
                      4s
                    </th>
                    <th scope="col" className="num">
                      6s
                    </th>
                    <th scope="col" className="num">
                      SR
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {inn.batters.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="field-hint">
                        No batting figures recorded yet.
                      </td>
                    </tr>
                  ) : (
                    inn.batters.map((batter) => {
                      const isOnCrease =
                        inn.status === 'in_progress' &&
                        !batter.isOut &&
                        (inn.activeState?.striker?.id === batter.playerId ||
                          inn.activeState?.nonStriker?.id === batter.playerId)
                      return (
                        <tr key={batter.playerId}>
                          <td>
                            <div className="sc-player-name">
                              {batter.name}
                              {isOnCrease ? '*' : ''}
                            </div>
                            <div className="sc-dismissal">{batter.dismissalText}</div>
                          </td>
                          <td className="num sc-strong">{batter.runs}</td>
                          <td className="num">{batter.ballsFaced}</td>
                          <td className="num">{batter.fours}</td>
                          <td className="num">{batter.sixes}</td>
                          <td className="num">{batter.strikeRate.toFixed(2)}</td>
                        </tr>
                      )
                    })
                  )}
                </tbody>
              </table>
            </div>

            <div className="sc-extras-row">
              <span>
                <strong>Extras:</strong> {inn.extras?.total ?? 0} (w{' '}
                {inn.extras?.wides ?? 0}, nb {inn.extras?.noBalls ?? 0}, b{' '}
                {inn.extras?.byes ?? 0}, lb {inn.extras?.legByes ?? 0})
              </span>
              {squadBattersYetToBat.length > 0 ? (
                <span className="sc-ytb">
                  <strong>Did not bat / yet to bat:</strong>{' '}
                  {squadBattersYetToBat.map((p) => p.name).join(', ')}
                </span>
              ) : null}
            </div>

            {Array.isArray(inn.fallOfWickets) && inn.fallOfWickets.length > 0 ? (
              <div className="sc-fow">
                <strong>Fall of wickets:</strong>{' '}
                {inn.fallOfWickets
                  .map(
                    (fow) =>
                      `${fow.wicketNumber}-${fow.score} (${fow.dismissedPlayerName}, ${fow.over} ov)`,
                  )
                  .join(' · ')}
              </div>
            ) : null}

            <h3 className="sc-subheading">Bowling — {bowlingTeamName}</h3>
            <div className="table-scroll">
              <table className="sc-table">
                <thead>
                  <tr>
                    <th scope="col">Bowler</th>
                    <th scope="col" className="num">
                      O
                    </th>
                    <th scope="col" className="num">
                      M
                    </th>
                    <th scope="col" className="num">
                      R
                    </th>
                    <th scope="col" className="num">
                      W
                    </th>
                    <th scope="col" className="num">
                      Econ
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {inn.bowlers.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="field-hint">
                        No bowling figures recorded yet.
                      </td>
                    </tr>
                  ) : (
                    inn.bowlers.map((bowler) => (
                      <tr key={bowler.playerId}>
                        <td className="sc-player-name">{bowler.name}</td>
                        <td className="num">{bowler.overs}</td>
                        <td className="num">{bowler.maidens}</td>
                        <td className="num">{bowler.runsConceded}</td>
                        <td className="num sc-strong">{bowler.wickets}</td>
                        <td className="num">{bowler.economy.toFixed(2)}</td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </section>
        )
      })}
    </div>
  )
}
