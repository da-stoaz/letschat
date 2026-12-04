import { useState, type ComponentProps } from 'react'
import { Skeleton } from '@/components/ui/skeleton'
import { cn } from '@/lib/utils'

/**
 * A chat image: downloaded only once it nears the viewport, with a skeleton in
 * its box until it has decoded, then faded in. The parent must be positioned
 * and give the image its size, so nothing shifts when it arrives.
 */
export function LazyImage({ className, src, onLoad, onError, ...props }: ComponentProps<'img'>) {
  // Keyed by src, so a retry with a new URL shows the skeleton again.
  const [settledSrc, setSettledSrc] = useState<string | undefined>(undefined)
  const settled = settledSrc === src
  return (
    <>
      {settled ? null : <Skeleton aria-hidden="true" className="absolute inset-0 rounded-none motion-reduce:animate-none" />}
      <img
        {...props}
        src={src}
        loading="lazy"
        decoding="async"
        onLoad={(event) => { setSettledSrc(src); onLoad?.(event) }}
        onError={(event) => { setSettledSrc(src); onError?.(event) }}
        className={cn(className, 'transition-opacity duration-200 motion-reduce:transition-none', settled ? 'opacity-100' : 'opacity-0')}
      />
    </>
  )
}
