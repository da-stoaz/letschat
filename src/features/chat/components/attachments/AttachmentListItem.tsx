import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { DownloadIcon, ExternalLinkIcon, FileIcon, Loader2Icon, MusicIcon, PlayIcon, VideoIcon, XIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { ImageUnavailable } from './ImageUnavailable'
import { LazyImage } from './LazyImage'
import { downloadAttachment } from '@/lib/attachmentDownload'
import type { ChatMessageAttachment } from '@/types/attachments'
import { formatFileSize, getAttachmentKind, isTextAttachment } from './attachmentUtils'
import { useVideoPlayerStore } from '@/stores/videoPlayerStore'
import { videoThumbnailKey } from './attachmentUtils'
import { videoSize } from './videoPresentation'
import { observeVideoDock } from './videoDock'
import type { AttachmentResolution } from './useAttachmentResolver'
import { cn } from '@/lib/utils'

type AttachmentListItemProps = {
  originId: string
  attachment: ChatMessageAttachment
  resolution: AttachmentResolution
  thumbnailUrl?: string | null
  onRetry: (storageKey: string) => void
  onImageError: (storageKey: string) => void
  onOpenImage: (image: { url: string; fileName: string }) => void
  onOpenPdf: (pdf: { url: string; fileName: string }) => void
  onOpenText: (text: { url: string; fileName: string }) => void
}

// Keyed on the storage key, not the sender-written MIME type or file name:
// core-api serves only `.pdf` keys as inline application/pdf and forces every
// other key to download, which an iframe preview cannot show.
function isPdfAttachment(attachment: ChatMessageAttachment): boolean {
  return attachment.storageKey.toLowerCase().endsWith('.pdf')
}

export function AttachmentListItem({ originId, attachment, resolution, thumbnailUrl, onRetry, onImageError, onOpenImage, onOpenPdf, onOpenText }: AttachmentListItemProps) {
  const cancelDownloadRef = useRef<(() => Promise<void>) | null>(null)
  const [isSaving, setIsSaving] = useState(false)
  const canOpen = Boolean(resolution.url)
  const [anchor, setAnchor] = useState<HTMLDivElement | null>(null)
  const player = useVideoPlayerStore(state => state.player?.storageKey === attachment.storageKey ? state.player : null)
  const isOrigin = player?.originId === originId
  const activeAnchor = useVideoPlayerStore(state => state.anchor)
  const isPlayingHere = Boolean(player && activeAnchor && activeAnchor === anchor)
  useLayoutEffect(() => {
    return () => { if (anchor) useVideoPlayerStore.getState().releaseAnchor(anchor) }
  }, [anchor])
  useEffect(() => {
    if (!anchor || !isOrigin) return
    return observeVideoDock(anchor, (visible, autoReturn) => useVideoPlayerStore.getState().setVisibility(originId, anchor, visible, autoReturn))
  }, [anchor, isOrigin, originId])
  const [posterMissing, setPosterMissing] = useState(false)
  const [posterAttempt, setPosterAttempt] = useState(0)
  const [posterRatio, setPosterRatio] = useState(16 / 9)
  const aspectRatio = player?.aspectRatio ?? posterRatio
  const popOut = (position = 0) => {
    if (!resolution.url) return
    if (player) { useVideoPlayerStore.getState().float(); return }
    useVideoPlayerStore.getState().open({ originId, url: resolution.url, storageKey: attachment.storageKey, fileName: attachment.fileName, poster: thumbnailUrl, aspectRatio, startAt: position })
  }
  useEffect(() => {
    if (!posterMissing || posterAttempt >= 20) return
    const timer = setTimeout(() => {
      onRetry(videoThumbnailKey(attachment.storageKey))
      setPosterAttempt(value => value + 1)
      setPosterMissing(false)
    }, Math.min(30_000, 3000 * (posterAttempt + 1)))
    return () => clearTimeout(timer)
  }, [posterMissing, posterAttempt, onRetry, attachment.storageKey])
  const [isCancelling, setIsCancelling] = useState(false)
  const [downloadProgressFraction, setDownloadProgressFraction] = useState<number | null>(null)
  const kind = getAttachmentKind(attachment.mimeType)
  const isPdf = isPdfAttachment(attachment)
  const isText = kind === 'file' && isTextAttachment(attachment.mimeType, attachment.fileName)
  const hasPreview = kind === 'video' || isPdf || isText
  const hasDownloadProgress = isSaving && downloadProgressFraction !== null
  const downloadPercent = hasDownloadProgress ? Math.round(downloadProgressFraction * 100) : null
  const saveLabel = isSaving ? (downloadPercent !== null ? `Saving ${downloadPercent}%` : 'Saving…') : 'Save'
  // Images and videos show as themselves, without a file card around them.
  const isMedia = kind === 'image' || kind === 'video'
  const [imageLoaded, setImageLoaded] = useState(false)

  const save = async () => {
    if (!resolution.url) return
    setIsSaving(true)
    setIsCancelling(false)
    setDownloadProgressFraction(0)
    cancelDownloadRef.current = null
    try {
      await downloadAttachment({
        url: resolution.url,
        fileName: attachment.fileName,
        onProgress: setDownloadProgressFraction,
        onCancelReady: (cancel) => {
          cancelDownloadRef.current = cancel
        },
      })
    } catch (error) {
      void error
    } finally {
      setIsSaving(false)
      setIsCancelling(false)
      setDownloadProgressFraction(null)
      cancelDownloadRef.current = null
    }
  }

  const renderKindIcon = () => {
    if (kind === 'video') return <VideoIcon className="size-4 text-muted-foreground" />
    if (kind === 'audio') return <MusicIcon className="size-4 text-muted-foreground" />
    return <FileIcon className="size-4 text-muted-foreground" />
  }

  return (
    <div className={cn('max-w-full', !isMedia && 'rounded-lg border border-border/70 bg-muted/20 p-1')} style={kind === 'video' ? { width: videoSize(aspectRatio, 60).width } : undefined}>
      {kind === 'image' ? (
        // Placeholder size until the image arrives, then the image's own shape.
        <div className={cn('group/media relative max-w-full', imageLoaded && resolution.url && !resolution.error ? 'w-fit' : 'h-72 w-72')}>
          {resolution.error ? (
            <div className="size-full overflow-hidden rounded-lg border border-border/60">
              <ImageUnavailable fileName={attachment.fileName} onRetry={() => onRetry(attachment.storageKey)} onSave={canOpen && !isSaving ? () => void save() : undefined} />
            </div>
          ) : (
            <button
              type="button"
              disabled={!canOpen}
              aria-label={`Open ${attachment.fileName}`}
              title={attachment.fileName}
              className="relative flex size-full cursor-zoom-in overflow-hidden rounded-lg focus-visible:outline-2 focus-visible:outline-ring"
              onClick={() => resolution.url && onOpenImage({ url: resolution.url, fileName: attachment.fileName })}
            >
              {resolution.url ? <LazyImage src={resolution.url} alt={attachment.fileName} className="max-h-72 max-w-full rounded-lg object-contain" onLoad={() => setImageLoaded(true)} onError={() => { setImageLoaded(false); onImageError(attachment.storageKey) }} />
                : <Skeleton aria-label={`Loading ${attachment.fileName}`} className="absolute inset-0 rounded-lg motion-reduce:animate-none" />}
            </button>
          )}
          {canOpen && !resolution.error ? (
            <Button type="button" size="icon-sm" variant="secondary" aria-label={saveLabel} title={saveLabel} disabled={isSaving} onClick={() => void save()}
              className={cn('absolute top-2 right-2 shadow-sm transition-opacity focus-visible:opacity-100 group-hover/media:opacity-100 pointer-coarse:hidden', !isSaving && 'opacity-0')}>
              {isSaving ? <Loader2Icon className="animate-spin" /> : <DownloadIcon />}
            </Button>
          ) : null}
        </div>
      ) : null}
      {kind === 'video' || (kind === 'audio' && canOpen) ? (
        <div className={kind === 'video' ? 'mb-1.5 overflow-hidden rounded-lg' : 'mb-1 overflow-hidden rounded-md border border-border/60 bg-background/50'}>
          {kind === 'video' ? (
            <div ref={setAnchor} className="grid">
              {!isPlayingHere ? (
                // No <video> until asked: WebKit buffers media on render whatever
                // `preload` says, which pulled GBs per page load. Only the small
                // poster image is fetched up front.
                <button
                  type="button"
                  disabled={!canOpen}
                  aria-label={`${player ? 'Show player for' : 'Play'} ${attachment.fileName}`}
                  className="relative mx-auto flex max-w-full items-center justify-center overflow-hidden bg-muted focus-visible:outline-2 focus-visible:outline-primary"
                  style={{ ...videoSize(aspectRatio, 60), gridArea: '1 / 1' }}
                  onClick={() => {
                    if (player) { useVideoPlayerStore.getState().float(); return }
                    if (resolution.url && anchor) useVideoPlayerStore.getState().open({
                      originId, url: resolution.url, storageKey: attachment.storageKey, fileName: attachment.fileName,
                      poster: thumbnailUrl, aspectRatio, startAt: 0,
                    }, anchor)
                  }}
                >
                  {thumbnailUrl && !posterMissing ? (
                    <LazyImage
                      key={posterAttempt}
                      src={thumbnailUrl}
                      alt=""
                      className="absolute inset-0 h-full w-full object-contain"
                      onLoad={event => { const img = event.currentTarget; setPosterRatio(img.naturalWidth / img.naturalHeight); setPosterMissing(false) }}
                      onError={() => setPosterMissing(true)}
                    />
                  ) : null}
                  <span className="absolute flex size-14 items-center justify-center rounded-full bg-black/60 text-white">
                    {canOpen ? <PlayIcon className="size-7 fill-current" /> : <Loader2Icon className="size-7 animate-spin" />}
                  </span>
                </button>
              ) : null}
            </div>
          ) : (
            <audio src={resolution.url ?? ''} preload="none" controls className="w-full p-1.5" />
          )}
        </div>
      ) : null}

      {kind === 'image' ? null : (
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            {renderKindIcon()}
            <p className={cn('truncate', isMedia ? 'text-xs text-muted-foreground' : 'text-sm font-medium')}>{attachment.fileName}</p>
          </div>
          {isMedia ? null : (
            <p className="text-xs text-muted-foreground">
              {formatFileSize(attachment.fileSize)} • {attachment.mimeType}
            </p>
          )}
          {resolution.error ? (
            <div className="flex items-center gap-2">
              <p className="text-xs text-destructive">{resolution.error}</p>
              <Button size="xs" variant="outline" onClick={() => onRetry(attachment.storageKey)}>
                Retry
              </Button>
            </div>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {hasPreview ? (
            <Button
              size="sm"
              variant="outline"
              disabled={!canOpen}
              onClick={() => {
                if (!resolution.url) return
                if (kind === 'video') {
                  popOut()
                  return
                }
                if (isPdf) {
                  onOpenPdf({ url: resolution.url, fileName: attachment.fileName })
                  return
                }
                if (isText) onOpenText({ url: resolution.url, fileName: attachment.fileName })
              }}
            >
              <ExternalLinkIcon className="size-4" />
              {kind === 'video' ? 'Pop out' : 'Preview'}
            </Button>
          ) : null}

          <Button
            size="sm"
            variant="ghost"
            disabled={!canOpen || isSaving}
            onClick={() => void save()}
          >
            {isSaving ? <Loader2Icon className="size-4 animate-spin" /> : <DownloadIcon className="size-4" />}
            {saveLabel}
          </Button>
          {isSaving ? (
            <Button
              size="sm"
              variant="outline"
              disabled={isCancelling}
              onClick={async () => {
                if (!isSaving) return
                setIsCancelling(true)
                await cancelDownloadRef.current?.()
              }}
            >
              <XIcon className="size-4" />
              {isCancelling ? 'Cancelling…' : 'Cancel'}
            </Button>
          ) : null}
        </div>
      </div>

      )}

      {isSaving ? (
        <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-muted">
          <div
            className="h-full rounded-full bg-primary transition-all duration-150 ease-out"
            style={{ width: hasDownloadProgress ? `${downloadPercent}%` : '35%' }}
          />
        </div>
      ) : null}
      {resolution.loading && kind !== 'video' && kind !== 'image' ? <p className="mt-1 text-xs text-muted-foreground">Loading secure file URL…</p> : null}
    </div>
  )
}
