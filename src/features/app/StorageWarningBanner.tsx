import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { TriangleAlertIcon, XIcon } from 'lucide-react'
import { authServiceSpaceStorage, authServiceUploadQuota } from '@/lib/authService'
import { withSessionTokenRetry } from '@/lib/uploadSession'
import { hasPermission, MANAGE_SPACE } from '@/lib/permissions'
import { useSpaceStanding } from '@/hooks/useSpaceStanding'
import { useConnectionStore } from '@/stores/connectionStore'
import { useServersStore } from '@/stores/serversStore'
import { Button } from '@/components/ui/button'
import { shouldShow, usedPercent, warningLevel } from './storageWarning'

const STALE_MS = 5 * 60_000

/**
 * Warns at 90% and again at 95% of the signed-in user's storage limit, and of
 * the open space's limit for people who can manage it. Uploads refresh both.
 */
export function StorageWarningBanner({ serverId }: { serverId: number | null }) {
  const navigate = useNavigate()
  const identity = useConnectionStore((s) => s.identity)
  const standing = useSpaceStanding(serverId)
  const spaceName = useServersStore((s) => s.servers.find((server) => server.id === serverId)?.name ?? 'This space')
  const canManageSpace = serverId !== null && hasPermission(standing, MANAGE_SPACE)

  const own = useQuery({
    queryKey: ['upload-quota'],
    queryFn: () => withSessionTokenRetry((sessionToken) => authServiceUploadQuota({ sessionToken })),
    staleTime: STALE_MS,
  })
  const space = useQuery({
    queryKey: ['space-storage', serverId],
    queryFn: () => withSessionTokenRetry((sessionToken) => authServiceSpaceStorage({ sessionToken, serverId: serverId! })),
    enabled: canManageSpace,
    staleTime: STALE_MS,
  })

  if (!identity) return null
  return (
    <>
      <Warning
        dismissKey={`letschat.storageWarning.${identity}.user`}
        usedBytes={own.data?.userStoredAndPendingBytes}
        limitBytes={own.data?.userStoredLimitBytes ?? 0}
        message={(p) => (p >= 100 ? 'Your storage is full.' : `You've used ${p}% of your storage.`)}
        actionLabel="Manage files"
        onAction={() => navigate('/app/settings', { state: { tab: 'storage' } })}
      />
      {canManageSpace ? (
        <Warning
          dismissKey={`letschat.storageWarning.${identity}.space.${serverId}`}
          usedBytes={space.data?.usedBytes}
          limitBytes={space.data?.limitBytes ?? 0}
          message={(p) => (p >= 100 ? `${spaceName}'s storage is full.` : `${spaceName} has used ${p}% of its storage.`)}
          actionLabel="View storage"
          onAction={() => navigate(`/app/${serverId}/manage#storage`, { state: { tab: 'server' } })}
        />
      ) : null}
    </>
  )
}

function Warning({ dismissKey, usedBytes, limitBytes, message, actionLabel, onAction }: {
  dismissKey: string
  usedBytes: number | null | undefined
  limitBytes: number
  message: (percent: number) => string
  actionLabel: string
  onAction: () => void
}) {
  const level = warningLevel(usedBytes, limitBytes)
  const [, rerender] = useState(0)
  const dismissedLevel = Number(localStorage.getItem(dismissKey) ?? 0)

  // Back under 90%: forget the dismissal so the next climb warns again.
  const known = usedBytes != null
  useEffect(() => {
    if (known && level === 0) localStorage.removeItem(dismissKey)
  }, [known, level, dismissKey])

  if (!shouldShow(level, dismissedLevel) || usedBytes == null) return null

  const dismiss = () => {
    localStorage.setItem(dismissKey, String(level))
    rerender((n) => n + 1)
  }

  return (
    <div role="status" className="flex shrink-0 items-center gap-3 border-b border-border/60 bg-card/80 px-4 py-2 text-sm text-foreground/80">
      <TriangleAlertIcon className={level >= 95 ? 'size-4 shrink-0 text-destructive' : 'size-4 shrink-0 text-amber-400'} />
      <span className="min-w-0 flex-1">
        {message(usedPercent(usedBytes, limitBytes))} New uploads are refused when it's full.
      </span>
      <Button type="button" variant="outline" size="sm" className="shrink-0" onClick={onAction}>
        {actionLabel}
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="size-7 shrink-0 text-muted-foreground hover:text-foreground"
        title="Dismiss"
        aria-label="Dismiss storage warning"
        onClick={dismiss}
      >
        <XIcon className="size-3.5" />
      </Button>
    </div>
  )
}
