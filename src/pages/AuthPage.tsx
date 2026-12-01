import { useEffect, useState } from 'react'
import { preventRepeatedSubmit } from '@/lib/preventRepeatedSubmit'
import { useLocation, useNavigate } from 'react-router-dom'
import { authReturnPath } from '../features/auth/returnPath'
import { CheckCircle2Icon, ServerIcon } from 'lucide-react'
import { useSelfStore } from '../stores/selfStore'
import { ConnectionTab } from '../features/settings/ConnectionTab'
import { AuthStatusScreen } from '../features/auth/AuthStatusScreen'
import { BlockedNoticeScreen } from '../features/auth/BlockedNoticeScreen'
import { ConfirmEmailScreen } from '../features/auth/ConfirmEmailScreen'
import { CredentialsForm } from '../features/auth/CredentialsForm'
import { ForgotPasswordForm } from '../features/auth/ForgotPasswordForm'
import { useEmailConfirmationPoll } from '../features/auth/useEmailConfirmationPoll'
import { isHostedWebBuild } from '../lib/tauri'
import {
  clearPendingRegistration,
  persistPendingRegistration,
  readPendingRegistration,
  type LoginNotice,
  type PendingRegistration,
} from '../features/auth/state'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { hostLabel, useServerConfigStore } from '../stores/serverConfigStore'

/**
 * Auth-screen orchestrator. Picks exactly one view to render and owns only the
 * state shared across them (the pending-registration slot + its background
 * confirmation poll, the blocked-account notice, the active view). Each view
 * lives in `features/auth/` and manages its own form state.
 */
export function AuthPage() {
  const navigate = useNavigate()
  const { search } = useLocation()
  const user = useSelfStore((s) => s.user)

  const [view, setView] = useState<'credentials' | 'forgot'>('credentials')
  const [connectionOpen, setConnectionOpen] = useState(false)
  const config = useServerConfigStore((s) => s.config)
  // The hosted web build is locked to its own instance — there is no server to
  // pick or change — so the server row and its dialog are hidden there.
  const showConnectionControls = !isHostedWebBuild()
  const [forgotEmail, setForgotEmail] = useState('')
  const [returnUsername, setReturnUsername] = useState('')

  const [pendingRegistration, setPendingRegistration] = useState<PendingRegistration | null>(
    readPendingRegistration,
  )
  const [pendingConfirmed, setPendingConfirmed] = useState(false)
  // Held only in memory (never persisted) so the poll can finish sign-in
  // automatically once the email is confirmed in the same session.
  const [pendingPassword, setPendingPassword] = useState<string | null>(null)
  const [loginNotice, setLoginNotice] = useState<LoginNotice | null>(null)

  useEffect(() => {
    if (user) navigate(authReturnPath(search), { replace: true })
  }, [navigate, search, user])

  useEmailConfirmationPoll({
    pending: pendingRegistration,
    confirmed: pendingConfirmed,
    password: pendingPassword,
    onConfirmedManual: () => setPendingConfirmed(true),
    onSignedIn: () => setPendingRegistration(null),
    onBlocked: (notice) => {
      setPendingRegistration(null)
      setLoginNotice(notice)
    },
  })

  function backToSignIn() {
    clearPendingRegistration()
    if (pendingRegistration) setReturnUsername(pendingRegistration.username)
    setPendingRegistration(null)
    setPendingConfirmed(false)
    setPendingPassword(null)
    setLoginNotice(null)
    setView('credentials')
  }

  const headerDescription = pendingRegistration
    ? pendingConfirmed
      ? 'Your account is ready.'
      : 'One more step to activate your account.'
    : loginNotice
      ? 'This account is not ready to sign in yet.'
      : view === 'forgot'
        ? 'Reset your password.'
        : 'Sign in'

  return (
      <section className="app-safe-area [--app-edge-padding:1rem] relative grid h-full min-h-0 overflow-y-auto place-items-center bg-[radial-gradient(1200px_800px_at_10%_-20%,--theme(--color-blue-500/25),transparent),radial-gradient(900px_700px_at_100%_0%,--theme(--color-cyan-500/20),transparent)] p-4">
      {showConnectionControls ? (
        <Dialog open={connectionOpen} onOpenChange={setConnectionOpen}>
          <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
            <DialogHeader><DialogTitle>Change server</DialogTitle></DialogHeader>
            <ConnectionTab />
          </DialogContent>
        </Dialog>
      ) : null}
      <Card className="w-full max-w-md border-border/70 bg-card/90 backdrop-blur-sm my-auto">
        <CardHeader>
          <CardTitle className="text-2xl">LetsChat</CardTitle>
          <CardDescription>{headerDescription}</CardDescription>
          {/* Desktop connects to any server, so say which one this is and let it change here. */}
          {showConnectionControls && config ? (
            <button
              type="button"
              className="mt-2 flex w-full items-center gap-2 rounded-lg border border-border/70 bg-muted/30 px-3 py-2 text-left text-sm transition-colors hover:bg-muted/60 focus-visible:outline-2 focus-visible:outline-ring"
              onClick={() => setConnectionOpen(true)}
            >
              <ServerIcon className="size-4 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate">{hostLabel(config)}</span>
              <span className="shrink-0 text-xs text-muted-foreground">Change</span>
            </button>
          ) : null}
        </CardHeader>
        <CardContent onKeyDownCapture={preventRepeatedSubmit}>{renderView()}</CardContent>
      </Card>
    </section>
  )

  function renderView() {
    if (pendingRegistration && pendingConfirmed) {
      return (
        <AuthStatusScreen
          icon={<CheckCircle2Icon className="size-6 text-emerald-500" />}
          tone="success"
          title="Email confirmed"
          description="Your account is active. Sign in to start chatting."
        >
          <Button type="button" className="w-full" onClick={backToSignIn}>
            Continue to sign in
          </Button>
        </AuthStatusScreen>
      )
    }

    if (pendingRegistration) {
      return <ConfirmEmailScreen pending={pendingRegistration} onBack={backToSignIn} onEmailChanged={email => {
        const updated = { ...pendingRegistration, email }
        persistPendingRegistration(updated)
        setPendingRegistration(updated)
      }} />
    }

    if (loginNotice) {
      return <BlockedNoticeScreen notice={loginNotice} onBack={() => setLoginNotice(null)} />
    }

    if (view === 'forgot') {
      return (
        <ForgotPasswordForm defaultEmail={forgotEmail} onBack={() => setView('credentials')} />
      )
    }

    return (
      <CredentialsForm
        defaultUsername={returnUsername}
        onPendingRegistration={(pending, password) => {
          persistPendingRegistration(pending)
          setReturnUsername(pending.username)
          setPendingRegistration(pending)
          setPendingConfirmed(false)
          setPendingPassword(password)
        }}
        onBlocked={setLoginNotice}
        onForgotPassword={(email) => {
          setForgotEmail(email)
          setView('forgot')
        }}
      />
    )
  }
}
