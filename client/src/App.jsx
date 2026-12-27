import { useEffect } from 'react'
import { Layout } from './components/Layout.jsx'
import { useAuth } from './context/authStore.js'
import { navigate, useRoute } from './lib/router.js'
import { AuthPage } from './pages/AuthPage.jsx'
import { LandingPage } from './pages/LandingPage.jsx'
import { LeaderboardPage } from './pages/LeaderboardPage.jsx'
import { MatchCentrePage } from './pages/MatchCentrePage.jsx'
import { MatchesPage } from './pages/MatchesPage.jsx'

function BackToMatchesLink() {
  return (
    <a
      href="/matches"
      className="btn btn-primary"
      onClick={(e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return
        e.preventDefault()
        navigate('/matches')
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
  const { user, loading: authLoading } = useAuth()

  // Signed-in users hitting `/` go straight to the match dashboard instead of the landing page.
  useEffect(() => {
    if (!authLoading && user && route.name === 'home') {
      navigate('/matches', { replace: true })
    }
  }, [authLoading, user, route.name])

  let content
  if (route.name === 'home') {
    if (authLoading) {
      content = (
        <section className="container" aria-live="polite" style={{ paddingBlock: '3rem' }}>
          <p className="state-body">Checking session…</p>
        </section>
      )
    } else if (user) {
      content = <MatchesPage />
    } else {
      content = <LandingPage />
    }
  } else if (route.name === 'matches') {
    content = <MatchesPage />
  } else if (route.name === 'auth') {
    content = <AuthPage />
  } else if (route.name === 'match') {
    content = <MatchCentrePage key={route.params.id} matchId={route.params.id} />
  } else if (route.name === 'leaderboard') {
    content = <LeaderboardPage />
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
