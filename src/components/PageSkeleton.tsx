import { Skeleton } from '@/components/ui/skeleton'

/**
 * Stand-in while a page's code loads. It fades in only after a short delay, so
 * the usual near-instant load shows nothing rather than a flicker.
 */
export function PageSkeleton() {
  return (
    <div role="status" aria-label="Loading" className="mx-auto w-full max-w-3xl space-y-4 p-4 animate-in fade-in fill-mode-backwards delay-300 duration-300 motion-reduce:animate-none">
      <Skeleton className="h-7 w-40 motion-reduce:animate-none" />
      <Skeleton className="h-9 w-full motion-reduce:animate-none" />
      <Skeleton className="h-40 w-full motion-reduce:animate-none" />
      <Skeleton className="h-24 w-full motion-reduce:animate-none" />
    </div>
  )
}
