import { Skeleton } from '@/components/ui/skeleton'
import { downloadAttachment } from '@/lib/attachmentDownload'
import { ImageUnavailable } from './ImageUnavailable'
import { LazyImage } from './LazyImage'
import { cn } from '@/lib/utils'

export type AttachmentImageGridItem = {
  storageKey: string
  fileName: string
  url: string | null
  loading: boolean
  error: string | null
}

type AttachmentImageGridProps = {
  items: AttachmentImageGridItem[]
  onOpen: (index: number) => void
  onRetry: (storageKey: string) => void
  onImageError: (storageKey: string) => void
}

function tileClassName(total: number, index: number): string {
  const isOddLast = total > 2 && total % 2 === 1 && index === total - 1
  return cn(
    'group relative overflow-hidden rounded-md border border-border/60 bg-background/60',
    total === 2 ? 'aspect-[4/3]' : 'aspect-square',
    isOddLast && 'col-span-2 aspect-[16/9]',
  )
}

export function AttachmentImageGrid({ items, onOpen, onRetry, onImageError }: AttachmentImageGridProps) {
  return (
    <div className="rounded-lg border border-border/70 bg-muted/20 p-1.5">
      <div className="mb-1 flex items-center justify-between px-1">
        <p className="text-xs font-medium text-muted-foreground">{items.length} images</p>
      </div>

      <div className="grid grid-cols-2 gap-1.5">
        {items.map((item, index) => (
          <div
            key={item.storageKey}
            className={tileClassName(items.length, index)}
          >
            {item.error ? (
              <ImageUnavailable
                fileName={item.fileName}
                // They usually fail together, so one Retry reloads them all.
                onRetry={() => items.filter((other) => other.error).forEach((other) => onRetry(other.storageKey))}
                onSave={item.url ? () => void downloadAttachment({ url: item.url!, fileName: item.fileName }).catch(() => {}) : undefined}
              />
            ) : item.url ? (
              <button type="button" className="h-full w-full" onClick={() => onOpen(index)} aria-label={`Preview ${item.fileName}`}>
              <LazyImage
                src={item.url}
                alt={item.fileName}
                className="h-full w-full object-cover transition-[opacity,transform] duration-150 group-hover:scale-[1.015]"
                onError={() => onImageError(item.storageKey)}
              />
              </button>
            ) : (
              <Skeleton aria-label={`Loading ${item.fileName}`} className="absolute inset-0 rounded-none motion-reduce:animate-none" />
            )}
          </div>
        ))}
      </div>
    </div>
  )
}
