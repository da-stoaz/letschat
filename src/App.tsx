import { lazy, useState } from 'react'
import { connectionKey, useCompatibilityStore } from './lib/compatibility'
import { Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom'
import { AppLayout } from './layouts/AppLayout'
import { AuthPage } from './pages/AuthPage'
import { authRedirectFor, authReturnPath } from './features/auth/returnPath'
import { InvitePage } from './pages/InvitePage'
import { SetupPage } from './pages/SetupPage'
import { NavigationPage } from './pages/NavigationPage'
import { useViewport } from './hooks/useViewport'
import { AppIndexPage } from './pages/AppIndexPage'
import { ServerChannelPage } from './pages/ServerChannelPage'
import { CallPage } from './pages/CallPage'
import { GroupPage } from './pages/GroupPage'
import { DMPage } from './pages/DMPage'
import { useSelfStore } from './stores/selfStore'
import { useConnectionStore } from './stores/connectionStore'
import { useServerConfigStore } from './stores/serverConfigStore'
import { useDeepLink } from './hooks/useDeepLink'
import { useWebAutoConfig } from './hooks/useWebAutoConfig'
import { WebJoinPage } from './pages/WebJoinPage'
import { WebConnectErrorPage } from './pages/WebConnectErrorPage'
import { DesktopAppBanner } from './features/web/DesktopAppBanner'
import { usePresenceLifecycle } from './hooks/usePresenceLifecycle'
import { useVoiceLifecycle } from './hooks/useVoiceLifecycle'
import { initializeSpacetime, REAUTHENTICATION_REQUIRED_MESSAGE } from './lib/spacetimedb'
import { SplashScreen } from './components/SplashScreen'

// Rarely visited pages load on first visit; AppLayout's Suspense shows a skeleton meanwhile.
const SettingsPage = lazy(() => import('./pages/SettingsPage').then((m) => ({ default: m.SettingsPage })))
const DiscoverPage = lazy(() => import('./pages/DiscoverPage').then((m) => ({ default: m.DiscoverPage })))
const ServerManagePage = lazy(() => import('./pages/ServerManagePage').then((m) => ({ default: m.ServerManagePage })))
import { getStoredToken } from './lib/spacetimedb/connection'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { LoaderCircleIcon, TriangleAlertIcon } from 'lucide-react'

function App() {
  useViewport()
  useDeepLink()
  const webAutoConfig = useWebAutoConfig()
  usePresenceLifecycle()
  useVoiceLifecycle()
  const user = useSelfStore((s) => s.user)
  const connectionStatus = useConnectionStore((s) => s.status)
  const connectionError = useConnectionStore((s) => s.errorMessage)
  const synced = useConnectionStore((s) => s.synced)
  const clearServerConfig = useServerConfigStore((s) => s.clearConfig)
  const config = useServerConfigStore((s) => s.config)
  const isConfigured = config !== null
  const admittedKey = useCompatibilityStore((s) => s.admittedKey)
  const hasHydrated = useServerConfigStore((s) => s.hasHydrated)
  const location = useLocation()
  const navigate = useNavigate()
  const onAuthRoute = location.pathname.startsWith('/auth')
  const onSetupRoute = location.pathname.startsWith('/setup')
  const onJoinRoute = location.pathname.startsWith('/join')
  const authenticationRequired = connectionError === REAUTHENTICATION_REQUIRED_MESSAGE
  // A reload with a saved session restores it instead of signing in again.
  // Until that settles, nobody is signed in yet, and the routes below would
  // show the sign-in form for the length of the connect. Adjusted during
  // render: the restore ends with a user, an initial sync, or an error.
  const [restoringSession, setRestoringSession] = useState(() => getStoredToken() !== undefined)
  if (restoringSession && (user || synced || connectionStatus === 'error')) setRestoringSession(false)

  if (!hasHydrated) {
    return <SplashScreen />
  }

  // Hosted-web build: single-tenant, locked to its own instance. It must NEVER
  // show the desktop "pick a server" Setup screen. While discovery is in flight
  // show the splash; if it fails show a locked retry screen — not the picker.
  const isHostedWeb = webAutoConfig !== 'inactive'
  if (isHostedWeb && !isConfigured) {
    return webAutoConfig === 'failed' ? <WebConnectErrorPage /> : <SplashScreen />
  }

  // Do not mount auth forms or their background polls before admission.
  if (config && admittedKey !== connectionKey(config)) return <SplashScreen />

  // Desktop / local dev only: unconfigured clients pick a server via Setup.
  if (!isHostedWeb && !isConfigured && !onSetupRoute && !onJoinRoute) {
    return <Navigate to="/setup" replace />
  }

  if (restoringSession && !onSetupRoute && !onJoinRoute) return <SplashScreen />

  if (connectionStatus === 'connecting' && !user && !onAuthRoute && !onSetupRoute) {
    return (
      <main className="grid min-h-full place-items-center bg-[radial-gradient(1200px_800px_at_10%_-20%,--theme(--color-blue-500/20),transparent),radial-gradient(900px_700px_at_100%_0%,--theme(--color-cyan-500/15),transparent)] p-4">
        <Card className="w-full max-w-md border-border/70 bg-card/90 backdrop-blur">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <LoaderCircleIcon className="size-5 animate-spin text-primary" />
              Connecting
            </CardTitle>
          </CardHeader>
          <CardContent className="text-sm text-muted-foreground">Establishing realtime connection...</CardContent>
        </Card>
      </main>
    )
  }

  if (connectionStatus === 'error' && !user && !onAuthRoute && !onSetupRoute) {
    return (
      <main className="grid min-h-full place-items-center bg-[radial-gradient(1200px_800px_at_10%_-20%,--theme(--color-blue-500/20),transparent),radial-gradient(900px_700px_at_100%_0%,--theme(--color-cyan-500/15),transparent)] p-4">
        <Card className="w-full max-w-md border-border/70 bg-card/90 backdrop-blur">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <TriangleAlertIcon className="size-5 text-destructive" />
              {authenticationRequired ? 'Session expired' : 'Couldn’t connect'}
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-4 text-sm text-muted-foreground">
            <p>{authenticationRequired
              ? 'Your saved session was rejected by the server. Sign in again to reconnect to your account.'
              : 'We couldn’t reach the realtime server. It may be offline or unreachable, or this app version may be out of date for it.'}
            </p>
            {connectionError ?
              <p className="max-h-32 overflow-auto rounded-md bg-muted/50 p-2 font-mono text-xs wrap-break-word">
                {connectionError}
              </p>
            : null}
            <div className="flex gap-2">
              {authenticationRequired ?
                <Button onClick={() => navigate('/auth')}>Sign in again</Button>
              : <Button onClick={() => void initializeSpacetime().catch(() => {})}>Try again</Button>}
              <Button variant="outline" onClick={() => isHostedWeb ? window.location.reload() : clearServerConfig()}>
                {isHostedWeb ? 'Reload' : 'Change server'}
              </Button>
            </div>
          </CardContent>
        </Card>
      </main>
    )
  }

  return (
    <div className="app-viewport flex min-h-0 flex-col">
      <DesktopAppBanner />
      <div className="min-h-0 flex-1">
        <Routes>
      <Route path="/setup" element={isConfigured ? <Navigate to="/" replace /> : <SetupPage />} />
      <Route path="/join" element={<WebJoinPage />} />
      <Route path="/" element={<Navigate to={user ? '/app' : '/auth'} replace />} />
      <Route path="/auth" element={user ? <Navigate to={authReturnPath(location.search)} replace /> : <AuthPage />} />
      <Route path="/invite/:token" element={<InvitePage />} />

      {/* Keep the deep link: a reload reaches here before the session restores. */}
      <Route path="/app" element={user ? <AppLayout /> : <Navigate to={authRedirectFor(location.pathname)} replace />}>
        <Route index element={<AppIndexPage />} />
        <Route path="spaces" element={<NavigationPage />} />
        <Route path="messages" element={<NavigationPage />} />
        <Route path="call" element={<CallPage />} />
        <Route path=":serverId/channels" element={<NavigationPage />} />
        <Route path="dm/:identity" element={<DMPage />} />
        <Route path="group/:groupId" element={<GroupPage />} />
        <Route path="settings" element={<SettingsPage />} />
        <Route path="discover" element={<DiscoverPage />} />
        <Route path=":serverId/manage" element={<ServerManagePage />} />
        <Route path=":serverId" element={<ServerChannelPage />} />
        <Route path=":serverId/:channelId" element={<ServerChannelPage />} />
      </Route>
        </Routes>
      </div>
    </div>
  )
}

export default App
