import { Layout } from './components/Layout.jsx'
import { navigate, useRoute } from './lib/router.js'
import { AuthPage } from './pages/AuthPage.jsx'
import { MatchesPage } from './pages/MatchesPage.jsx'

function BackToMatchesLink() {
  return (
    <a
      href="/"
      className="btn btn-primary"
      onClick={(e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return
        e.preventDefault()
        navigate('/')
      }}
    >
      Back to matches
    </a>
  )
}

function ReservedRouteView({ kicker, title, body }) {
  return (
    <section>
      <header className="page-header">
        <p className="page-kicker">{kicker}</p>
        <h1 className="page-title">{title}</h1>
      </header>
      <div className="state-panel">
        <p className="state-body">{body}</p>
        <BackToMatchesLink />
      </div>
    </section>
  )
}

export function App() {
  const route = useRoute()

  let content
  if (route.name === 'home') {
    content = <MatchesPage />
  } else if (route.name === 'auth') {
    content = <AuthPage />
  } else if (route.name === 'match') {
    content = (
      <ReservedRouteView
        kicker="Stage 9B"
        title="Match centre coming next"
        body={`Route reserved for match "${route.params.id}". Live scoreboard, WebSocket ball feed, commentary, and scorecard arrive in Stage 9B.`}
      />
    )
  } else if (route.name === 'leaderboard') {
    content = (
      <ReservedRouteView
        kicker="Stage 9C"
        title="Leaderboard coming next"
        body="Route reserved for fan prediction rankings, points breakdown, and streak stats, arriving in Stage 9C."
      />
    )
  } else {
    content = (
      <ReservedRouteView
        kicker="404"
        title="Page not found"
        body={`No page exists at "${route.path}". Return to the match slate to browse available fixtures.`}
      />
    )
  }

  return <Layout route={route}>{content}</Layout>
}

export default App
