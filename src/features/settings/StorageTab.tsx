import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Trash2Icon } from 'lucide-react'
import { toast } from 'sonner'
import { authServiceDeleteUpload, authServiceMyUploads, authServiceUploadQuota, type MyUpload } from '@/lib/authService'
import { withSessionTokenRetry } from '@/lib/uploadSession'
import { reducers } from '@/lib/spacetimedb'
import { formatFileSize } from '@/features/chat/components/attachments/attachmentUtils'
import { useChannelsStore } from '@/stores/channelsStore'
import { useServersStore } from '@/stores/serversStore'
import { useGroupStore } from '@/stores/groupStore'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { ConfirmActionDialog } from '@/components/ConfirmActionDialog'
import { StorageMeter } from '@/components/StorageMeter'
import { filePlace } from './filePlace'

function usePlaceLabel(storageKey: string): string {
  const place = filePlace(storageKey)
  const channelsByServer = useChannelsStore((s) => s.channelsByServer)
  const servers = useServersStore((s) => s.servers)
  const groups = useGroupStore((s) => s.groups)
  switch (place.kind) {
    case 'channel': {
      const channel = Object.values(channelsByServer).flat().find((c) => c.id === place.channelId)
      const space = channel ? servers.find((s) => s.id === channel.serverId) : undefined
      return channel ? `#${channel.name}${space ? ` in ${space.name}` : ''}` : 'A channel'
    }
    case 'dm': return `DM with @${place.partner}`
    case 'group': return groups.find((g) => g.id === place.groupId)?.name ?? 'A group'
    case 'avatar': return 'Profile picture'
    case 'icon': return `Icon of ${servers.find((s) => s.id === place.serverId)?.name ?? 'a space'}`
    case 'older': return 'A message'
  }
}

function FileRow({ file, onDelete }: { file: MyUpload; onDelete: (file: MyUpload) => void }) {
  const place = usePlaceLabel(file.storageKey)
  const { kind } = filePlace(file.storageKey)
  const date = new Date(file.confirmedAt * 1000).toLocaleDateString()
  return (
    <li className="flex items-center gap-3 py-2">
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm">{file.fileName}</p>
        <p className="truncate text-xs text-muted-foreground">{formatFileSize(file.bytes)} · {place} · {date}</p>
      </div>
      {kind === 'avatar' || kind === 'icon' ? null : (
        <Button type="button" variant="ghost" size="icon-sm" aria-label={`Delete ${file.fileName}`} onClick={() => onDelete(file)}>
          <Trash2Icon />
        </Button>
      )}
    </li>
  )
}

/** Your stored files against the instance limits, and the largest ones to delete. */
export function StorageTab() {
  const queryClient = useQueryClient()
  const [deleting, setDeleting] = useState<MyUpload | null>(null)
  const quota = useQuery({
    queryKey: ['upload-quota'],
    queryFn: () => withSessionTokenRetry((sessionToken) => authServiceUploadQuota({ sessionToken })),
  })
  const files = useQuery({
    queryKey: ['my-uploads'],
    queryFn: () => withSessionTokenRetry((sessionToken) => authServiceMyUploads({ sessionToken })),
  })

  const remove = async (file: MyUpload) => {
    // Off the messages first; core-api then deletes it only if nothing references it.
    await reducers.removeMyAttachment(file.storageKey)
    await withSessionTokenRetry((sessionToken) => authServiceDeleteUpload({ sessionToken, storageKey: file.storageKey }))
    toast.success(`Deleted ${file.fileName}`)
    void queryClient.invalidateQueries({ queryKey: ['my-uploads'] })
    void queryClient.invalidateQueries({ queryKey: ['upload-quota'] })
    void queryClient.invalidateQueries({ queryKey: ['space-storage'] })
  }

  const q = quota.data
  let stored = 'Checking…'
  if (quota.isError) stored = 'Storage usage is unavailable right now.'
  else if (q && q.userStoredAndPendingBytes === null) stored = 'Your files are still being counted.'
  else if (q) {
    const used = formatFileSize(q.userStoredAndPendingBytes ?? 0)
    stored = q.userStoredLimitBytes > 0 ? `${used} of ${formatFileSize(q.userStoredLimitBytes)} stored` : `${used} stored`
  }
  const today = q ? q.dailyChargedBytes + q.dailyReservedBytes : 0

  return (
    <div className="space-y-3">
      <Card className="border-border/70 bg-muted/20">
        <CardHeader className="pb-3">
          <CardTitle className="text-base">Storage</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="space-y-2">
            <p className="text-sm">{stored}</p>
            {q?.userStoredAndPendingBytes != null ? (
              <StorageMeter label="Your storage used" usedBytes={q.userStoredAndPendingBytes} limitBytes={q.userStoredLimitBytes} />
            ) : null}
          </div>
          {q && q.dailyLimitBytes > 0 ? (
            <div className="space-y-2">
              <p className="text-sm">Today: {formatFileSize(today)} of {formatFileSize(q.dailyLimitBytes)} uploaded</p>
              <StorageMeter label="Uploaded today" usedBytes={today} limitBytes={q.dailyLimitBytes} />
            </div>
          ) : null}
        </CardContent>
      </Card>

      <Card className="border-border/70 bg-muted/20">
        <CardHeader className="pb-1">
          <CardTitle className="text-base">Largest files</CardTitle>
        </CardHeader>
        <CardContent>
          {files.isError ? <p className="text-sm text-muted-foreground">Your files are unavailable right now.</p>
            : !files.data ? <p className="text-sm text-muted-foreground">Loading…</p>
            : files.data.files.length === 0 ? <p className="text-sm text-muted-foreground">You haven't stored any files.</p>
            : (
              <ul className="divide-y divide-border/60">
                {files.data.files.map((file) => <FileRow key={file.storageKey} file={file} onDelete={setDeleting} />)}
              </ul>
            )}
        </CardContent>
      </Card>

      <ConfirmActionDialog
        open={deleting !== null}
        title={`Delete ${deleting?.fileName ?? 'file'}?`}
        description="It's deleted for everyone and can't be restored. Its message stays with “File removed” in its place; a message that was only this file is deleted."
        action="Delete"
        onClose={() => setDeleting(null)}
        onConfirm={() => (deleting ? remove(deleting) : undefined)}
      />
    </div>
  )
}
