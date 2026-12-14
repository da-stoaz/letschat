import { useMemo, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ChevronDownIcon, FileIcon, MusicIcon, PlayIcon, Trash2Icon } from 'lucide-react'
import { toast } from 'sonner'
import { authServiceDeleteUpload, authServiceMyUploads, authServiceUploadQuota, type MyUpload } from '@/lib/authService'
import { withSessionTokenRetry } from '@/lib/uploadSession'
import { reducers } from '@/lib/spacetimedb'
import { formatFileSize, getAttachmentKind, videoThumbnailKey } from '@/features/chat/components/attachments/attachmentUtils'
import { useAttachmentResolver } from '@/features/chat/components/attachments/useAttachmentResolver'
import { LazyImage } from '@/features/chat/components/attachments/LazyImage'
import { MessageAttachmentList } from '@/features/chat/MessageAttachmentList'
import type { ChatMessageAttachment } from '@/types/attachments'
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

const asAttachment = (file: MyUpload): ChatMessageAttachment =>
  ({ storageKey: file.storageKey, fileName: file.fileName, fileSize: file.bytes, mimeType: file.mimeType })

function Thumbnail({ file, url }: { file: MyUpload; url: string | null }) {
  const [broken, setBroken] = useState(false)
  const kind = getAttachmentKind(file.mimeType)
  const Icon = kind === 'audio' ? MusicIcon : kind === 'video' ? PlayIcon : FileIcon
  return (
    <span className="relative flex size-10 shrink-0 items-center justify-center overflow-hidden rounded-md bg-muted">
      {url && !broken ? (
        <>
          <LazyImage src={url} alt="" className="absolute inset-0 size-full object-cover" onError={() => setBroken(true)} />
          {kind === 'video' ? <PlayIcon aria-hidden="true" className="relative size-4 fill-white text-white drop-shadow" /> : null}
        </>
      ) : <Icon aria-hidden="true" className="size-4 text-muted-foreground" />}
    </span>
  )
}

function FileRow({ file, thumbnailUrl, onDelete }: { file: MyUpload; thumbnailUrl: string | null; onDelete: (file: MyUpload) => void }) {
  const [open, setOpen] = useState(false)
  const place = usePlaceLabel(file.storageKey)
  const { kind } = filePlace(file.storageKey)
  const date = new Date(file.confirmedAt * 1000).toLocaleDateString()
  return (
    <li className="py-1.5">
      <div className="flex items-center gap-2">
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}
          className="flex min-w-0 flex-1 items-center gap-3 rounded-md p-1 text-left hover:bg-muted/40">
          <Thumbnail file={file} url={thumbnailUrl} />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm">{file.fileName}</span>
            <span className="block truncate text-xs text-muted-foreground">{formatFileSize(file.bytes)} · {place} · {date}</span>
          </span>
          <ChevronDownIcon aria-hidden="true" className={`size-4 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none ${open ? 'rotate-180' : ''}`} />
        </button>
        {kind === 'avatar' || kind === 'icon' ? <span className="size-8 shrink-0" /> : (
          <Button type="button" variant="ghost" size="icon-sm" aria-label={`Delete ${file.fileName}`} onClick={() => onDelete(file)}>
            <Trash2Icon />
          </Button>
        )}
      </div>
      {open ? (
        <div className="mt-1.5 pl-14 pr-10">
          <MessageAttachmentList messageKey="settings-storage" attachments={[asAttachment(file)]} />
        </div>
      ) : null}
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
  // Pictures and video posters, so a file is recognisable without opening it.
  const media = useMemo(() => (files.data?.files ?? [])
    .filter((file) => ['image', 'video'].includes(getAttachmentKind(file.mimeType)))
    .map(asAttachment), [files.data])
  const { getResolution } = useAttachmentResolver(media)
  const thumbnailUrl = (file: MyUpload) => {
    const kind = getAttachmentKind(file.mimeType)
    if (kind === 'image') return getResolution(file.storageKey).url
    return kind === 'video' ? getResolution(videoThumbnailKey(file.storageKey)).url : null
  }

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
                {files.data.files.map((file) => <FileRow key={file.storageKey} file={file} thumbnailUrl={thumbnailUrl(file)} onDelete={setDeleting} />)}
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
