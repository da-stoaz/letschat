import { ImageOffIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'

type ImageUnavailableProps = {
  fileName: string
  onRetry: () => void
  /** Offered while the file has a URL: the browser may just not know the format. */
  onSave?: () => void
}

/** Fills the image's box in place of the browser's broken-image icon. */
export function ImageUnavailable({ fileName, onRetry, onSave }: ImageUnavailableProps) {
  return (
    <div className="flex size-full flex-col items-center justify-center gap-1 bg-muted/40 p-2 text-center">
      <ImageOffIcon aria-hidden="true" className="size-5 shrink-0 text-muted-foreground" />
      <p className="max-w-full shrink-0 truncate text-xs font-medium">{fileName}</p>
      <p className="shrink-0 text-xs text-muted-foreground">Can’t load right now</p>
      <div className="mt-1 flex shrink-0 gap-1">
        <Button type="button" size="xs" variant="outline" aria-label={`Retry ${fileName}`} onClick={onRetry}>Retry</Button>
        {onSave ? <Button type="button" size="xs" variant="ghost" aria-label={`Save ${fileName}`} onClick={onSave}>Save</Button> : null}
      </div>
    </div>
  )
}
