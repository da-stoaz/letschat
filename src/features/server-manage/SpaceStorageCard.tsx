import { useEffect, useRef } from 'react'
import { useLocation } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { HardDriveIcon } from 'lucide-react'
import { authServiceSpaceStorage } from '@/lib/authService'
import { withSessionTokenRetry } from '@/lib/uploadSession'
import { formatFileSize } from '@/features/chat/components/attachments/attachmentUtils'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { StorageMeter } from '@/components/StorageMeter'

/** Files posted in this space's channels, against the instance's per-space limit. */
export function SpaceStorageCard({ serverId }: { serverId: number }) {
  const { data, isError } = useQuery({
    queryKey: ['space-storage', serverId],
    queryFn: () => withSessionTokenRetry((sessionToken) => authServiceSpaceStorage({ sessionToken, serverId })),
    staleTime: 60_000,
  })
  // The storage warning banner links here with #storage.
  const ref = useRef<HTMLDivElement>(null)
  const { hash } = useLocation()
  useEffect(() => {
    if (hash === '#storage') ref.current?.scrollIntoView({ block: 'center' })
  }, [hash])

  let summary = 'Checking…'
  if (isError) summary = 'Storage usage is unavailable right now.'
  else if (data && data.usedBytes === null) summary = 'Storage usage is still being counted.'
  else if (data) {
    const used = formatFileSize(data.usedBytes ?? 0)
    summary = data.limitBytes > 0 ? `${used} of ${formatFileSize(data.limitBytes)} used` : `${used} used`
  }
  const share = data?.usedBytes != null && data.limitBytes > 0 ? Math.min(1, data.usedBytes / data.limitBytes) : null

  return (
    <Card ref={ref} className="border-border/70 bg-background/40">
      <CardHeader className="pb-3">
        <CardTitle className="flex items-center gap-2 text-base">
          <HardDriveIcon className="size-4 text-muted-foreground" />
          Storage
        </CardTitle>
        <CardDescription>Files posted in this space's channels, by every member. DMs and groups don't count.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-2">
        <p className="text-sm">{summary}</p>
        {data?.usedBytes != null ? <StorageMeter label="Space storage used" usedBytes={data.usedBytes} limitBytes={data.limitBytes} /> : null}
        {share !== null && share >= 0.9 ? (
          <p className="text-xs text-muted-foreground">When it's full, new uploads are refused until old files are deleted.</p>
        ) : null}
      </CardContent>
    </Card>
  )
}
