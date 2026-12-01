import { selectServer, cancelServerSelection } from '../../lib/selectServer'
import { CLIENT_VERSION } from '../../lib/clientCompatibility'
import { CopyButton } from '@/components/CopyButton'
import { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { QRCodeSVG } from 'qrcode.react'
import { buildJoinLink, hostLabel, useServerConfigStore } from '../../stores/serverConfigStore'
import { useConnectionStore, type ConnectionStatus } from '../../stores/connectionStore'
import { isHostedWebBuild } from '../../lib/tauri'
import { cn } from '../../lib/utils'
import { Button } from '@/components/ui/button'
import { ChevronRightIcon, PlusIcon, QrCodeIcon, ServerIcon, XIcon } from 'lucide-react'

const STATUS: Record<ConnectionStatus, { label: string; dot: string }> = {
  connecting: { label: 'Connecting…', dot: 'bg-amber-400' },
  connected: { label: 'Connected', dot: 'bg-emerald-400' },
  disconnected: { label: 'Disconnected', dot: 'bg-muted-foreground' },
  error: { label: 'Connection problem', dot: 'bg-destructive' },
}

/** One label/value row inside the technical-details disclosure. */
function DetailRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-baseline justify-between gap-4">
      <span className="shrink-0 text-foreground/80">{label}</span>
      <span className="truncate text-right">{value}</span>
    </div>
  )
}

export function ConnectionTab() {
  const config = useServerConfigStore((s) => s.config)
  const knownHosts = useServerConfigStore((s) => s.knownHosts)
  const clearConfig = useServerConfigStore((s) => s.clearConfig)
  const forgetHost = useServerConfigStore((s) => s.forgetHost)
  const status = useConnectionStore((s) => s.status)
  const identity = useConnectionStore((s) => s.identity)
  const navigate = useNavigate()
  const [showQr, setShowQr] = useState(false)

  if (!config) return null

  // Hosted web is locked to its own instance: changing server would clear the
  // config and strand the locked-instance bootstrap, so switching is hidden.
  const canSwitch = !isHostedWebBuild()
  const host = hostLabel(config)
  const joinLink = buildJoinLink(config)
  const otherHosts = knownHosts.filter((known) => known.authServiceUrl !== config.authServiceUrl)

  return (
    <div className="space-y-6">
      <section className="space-y-2">
        <h2 className="text-sm font-medium">{canSwitch ? 'Servers' : 'Server'}</h2>
        <ul className="divide-y divide-border/70 overflow-hidden rounded-lg border border-border/70">
          <li className="space-y-2 bg-muted/20 p-3">
            <div className="flex items-center gap-3">
              <ServerIcon className="size-4 shrink-0 text-muted-foreground" />
              <p className="min-w-0 flex-1 truncate font-medium">{host}</p>
              <span className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
                <span className={cn('size-2 rounded-full', STATUS[status].dot)} />
                {STATUS[status].label}
              </span>
            </div>
            {/* Nobody needs these until something is broken, and then they are
              the first thing an operator asks for. */}
            <details className="group pl-7 [&_summary::-webkit-details-marker]:hidden">
              <summary className="flex w-fit cursor-pointer list-none items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
                <ChevronRightIcon className="size-3.5 transition-transform group-open:rotate-90" />
                Technical details
              </summary>
              <div className="mt-2 space-y-1.5 font-mono text-xs text-muted-foreground">
                <DetailRow label="App version" value={CLIENT_VERSION} />
                <DetailRow label="SpacetimeDB" value={config.spacetimedbUri} />
                <DetailRow label="Auth" value={config.authServiceUrl} />
                <DetailRow label="LiveKit" value={config.livekitUrl} />
                <DetailRow label="Database" value={config.spacetimedbDatabase} />
                {identity ? (
                  <div className="space-y-0.5 pt-1">
                    <span className="text-foreground/80">Identity</span>
                    <p className="break-all">{identity}</p>
                  </div>
                ) : null}
              </div>
            </details>
          </li>
          {canSwitch ? otherHosts.map((other) => (
            <li key={other.authServiceUrl} className="flex items-center gap-3 p-3">
              <ServerIcon className="size-4 shrink-0 text-muted-foreground" />
              <p className="min-w-0 flex-1 truncate">{hostLabel(other)}</p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  void selectServer(other).then(() => navigate('/auth')).catch(() => {})
                }}
              >
                Switch
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={`Forget ${hostLabel(other)}`}
                title="Forget this server"
                onClick={() => forgetHost(other.authServiceUrl)}
              >
                <XIcon className="size-3.5" />
              </Button>
            </li>
          )) : null}
        </ul>
        {canSwitch ? (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs text-muted-foreground">Switching signs you out of {host}. Your account there stays.</p>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => {
                cancelServerSelection()
                clearConfig()
                navigate('/setup')
              }}
            >
              <PlusIcon className="size-3.5" />
              Add a server
            </Button>
          </div>
        ) : null}
      </section>

      <section className="space-y-2">
        <h2 className="text-sm font-medium">Share this server</h2>
        <p className="text-xs text-muted-foreground">
          Opening this link sets up LetsChat on {host} for someone new. To bring them into a space, send a space invite instead.
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <CopyButton text={joinLink} label="Copy server link" />
          <Button type="button" variant="ghost" size="sm" aria-pressed={showQr} onClick={() => setShowQr((v) => !v)}>
            <QrCodeIcon className="size-3.5" />
            {showQr ? 'Hide QR code' : 'Show QR code'}
          </Button>
        </div>
        {showQr ? (
          <div className="w-fit rounded-lg bg-white p-3">
            <QRCodeSVG value={joinLink} size={160} />
          </div>
        ) : null}
      </section>
    </div>
  )
}
