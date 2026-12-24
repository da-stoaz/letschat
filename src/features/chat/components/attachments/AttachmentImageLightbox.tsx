import { useEffect, useRef, useState, type ComponentProps, type ReactNode } from 'react'
import { TransformComponent, TransformWrapper, type ReactZoomPanPinchContentRef } from 'react-zoom-pan-pinch'
import { ChevronLeftIcon, ChevronRightIcon, DownloadIcon, Loader2Icon, MinusIcon, PlusIcon, XIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog'
import { downloadAttachment } from '@/lib/attachmentDownload'
import { useReducedMotion } from '@/hooks/useReducedMotion'
import { cn } from '@/lib/utils'

type PreviewImage = {
  storageKey: string
  url: string | null
  fileName: string
  loading?: boolean
  error?: string | null
}

type AttachmentImageLightboxProps = {
  images: PreviewImage[]
  initialIndex: number | null
  onClose: () => void
  onImageError: (storageKey: string) => void
}

const MAX_SCALE = 4
/** How far a downward swipe must travel before letting go closes the viewer. */
const DISMISS_PX = 110

function clampIndex(index: number, length: number): number {
  return Math.min(Math.max(index, 0), Math.max(length - 1, 0))
}

function IconButton({ label, className, ...props }: { label: string } & ComponentProps<typeof Button>) {
  return (
    <Button type="button" size="icon" variant="ghost" aria-label={label} title={label}
      className={cn('rounded-full text-white hover:bg-white/15 hover:text-white pointer-coarse:size-11', className)} {...props} />
  )
}

/**
 * Full-screen image viewer. Images sit side by side in a snapping scroller, so
 * a swipe moves between them with native physics; a swipe down, Escape, or a
 * click beside the image closes it. Pinch, wheel or double-tap zooms.
 */
export function AttachmentImageLightbox({ images, initialIndex, onClose, onImageError }: AttachmentImageLightboxProps) {
  const reducedMotion = useReducedMotion()
  const animationTime = reducedMotion ? 0 : 200
  const count = images.length
  const [current, setCurrent] = useState(() => clampIndex(initialIndex ?? 0, count))
  const [zoomScale, setZoomScale] = useState(1)
  const [isSaving, setIsSaving] = useState(false)
  const [dragY, setDragY] = useState(0)
  const scroller = useRef<HTMLDivElement | null>(null)
  const positioned = useRef(false)
  const strip = useRef<HTMLDivElement | null>(null)
  const zoom = useRef<ReactZoomPanPinchContentRef | null>(null)
  const pull = useRef<{ x: number; y: number; vertical: boolean | null } | null>(null)
  const pressAt = useRef<{ x: number; y: number } | null>(null)
  const lastTouchAt = useRef(0)
  const secondTap = useRef(false)
  const zoomed = zoomScale > 1.01
  const active = images[current] ?? null

  const go = (index: number) => {
    const el = scroller.current
    if (!el || index < 0 || index >= count) return
    el.scrollTo({ left: index * el.clientWidth, behavior: reducedMotion ? 'auto' : 'smooth' })
  }

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.altKey || event.ctrlKey || event.metaKey) return
      const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0
      if (!step) return
      event.preventDefault()
      go(current + step)
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => document.removeEventListener('keydown', onKeyDown, true)
  })

  // Keep the current thumbnail in view as the images change.
  useEffect(() => {
    strip.current?.children[current]?.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: reducedMotion ? 'auto' : 'smooth' })
  }, [current, reducedMotion])

  const save = async () => {
    if (!active?.url) return
    setIsSaving(true)
    try {
      await downloadAttachment({ url: active.url, fileName: active.fileName })
    } catch {
      // The shared download helper reports failures; keep the viewer open.
    } finally {
      setIsSaving(false)
    }
  }

  // Inline padding: the zoom library's stylesheet resets padding on its content box.
  const imageBox = 'flex size-full items-center justify-center'
  const imagePadding = { padding: '0.5rem var(--image-inset-x)' }
  const renderImage = (image: PreviewImage) => (
    <img src={image.url ?? undefined} alt={image.fileName} draggable={false} onError={() => onImageError(image.storageKey)} className="max-h-full max-w-full select-none object-contain" />
  )
  const placeholder = (image: PreviewImage): ReactNode => image.loading
    ? <Loader2Icon className="size-6 animate-spin text-white/60" aria-label="Loading image" />
    : <p className="px-6 text-center text-sm text-white/70">{image.error ?? 'Image unavailable'}</p>
  const chrome = { opacity: dragY ? 0 : 1, transition: 'opacity 150ms' }

  return (
    <Dialog open={initialIndex !== null} onOpenChange={(nextOpen) => !nextOpen && onClose()}>
      <DialogContent
        showCloseButton={false}
        style={dragY ? { backgroundColor: `rgb(0 0 0 / ${Math.max(0.25, 1 - dragY / 350)})` } : undefined}
        className="attachment-lightbox !inset-0 !top-[var(--app-top,0px)] !left-0 !z-[80] !flex !h-[var(--app-height,100dvh)] !w-screen !max-w-none !translate-x-0 !translate-y-0 !flex-col !gap-0 !rounded-none !border-0 !pt-[env(safe-area-inset-top)] !pr-[env(safe-area-inset-right)] !pb-[env(safe-area-inset-bottom)] !pl-[env(safe-area-inset-left)] !ring-0 !sm:max-w-none bg-black text-white"
      >
        <header className="flex shrink-0 items-center gap-1 py-2 pr-2 pl-4" style={chrome}>
          <div className="min-w-0 flex-1">
            <DialogTitle className="truncate text-sm leading-normal font-medium">{active?.fileName ?? 'Image'}</DialogTitle>
            {count > 1 ? <p className="text-xs text-white/60">{current + 1} of {count}</p> : null}
          </div>
          <div className="flex items-center pointer-coarse:hidden">
            <IconButton label="Zoom out" disabled={!zoomed} onClick={() => zoom.current?.zoomOut(undefined, animationTime)}><MinusIcon /></IconButton>
            {zoomed ? (
              <Button type="button" variant="ghost" size="sm" aria-label="Reset zoom" title="Reset zoom"
                className="min-w-14 rounded-full text-white tabular-nums hover:bg-white/15 hover:text-white"
                onClick={() => zoom.current?.resetTransform(animationTime)}>{Math.round(zoomScale * 100)}%</Button>
            ) : null}
            <IconButton label="Zoom in" disabled={zoomScale >= MAX_SCALE} onClick={() => zoom.current?.zoomIn(undefined, animationTime)}><PlusIcon /></IconButton>
          </div>
          <IconButton label="Save image" disabled={!active?.url || isSaving} onClick={() => void save()}>
            {isSaving ? <Loader2Icon className="animate-spin" /> : <DownloadIcon />}
          </IconButton>
          <IconButton label="Close" onClick={onClose}><XIcon /></IconButton>
        </header>

        <div className="relative min-h-0 flex-1">
          <div
            ref={(el) => {
              scroller.current = el
              if (el && !positioned.current) {
                positioned.current = true
                el.scrollLeft = current * el.clientWidth
              }
            }}
            className={cn('flex size-full snap-x snap-mandatory overflow-x-auto overscroll-x-contain [scrollbar-width:none]', zoomed && 'overflow-x-hidden')}
            // The browser pans between images; vertical drags and pinches are ours.
            style={{ touchAction: zoomed ? 'none' : 'pan-x', translate: `0 ${dragY}px`, transition: dragY || reducedMotion ? 'none' : 'translate 200ms ease-out' }}
            onScroll={(event) => {
              const el = event.currentTarget
              const index = clampIndex(Math.round(el.scrollLeft / el.clientWidth), count)
              if (index !== current) {
                setCurrent(index)
                setZoomScale(1)
              }
            }}
            onTouchStart={(event) => {
              secondTap.current = event.timeStamp - lastTouchAt.current < 300
              lastTouchAt.current = event.timeStamp
              const touch = event.touches[0]
              pull.current = event.touches.length === 1 && !zoomed ? { x: touch.clientX, y: touch.clientY, vertical: null } : null
            }}
            onTouchMove={(event) => {
              const start = pull.current
              if (!start) return
              if (event.touches.length !== 1) { pull.current = null; setDragY(0); return }
              const dx = event.touches[0].clientX - start.x
              const dy = event.touches[0].clientY - start.y
              if (start.vertical === null) {
                if (Math.hypot(dx, dy) < 8) return
                start.vertical = Math.abs(dy) > Math.abs(dx)
              }
              if (start.vertical) setDragY(Math.max(0, dy))
            }}
            onTouchEnd={(event) => {
              // A double tap zooms; its emulated mouse events would start a pan
              // that cuts the zoom animation short.
              if (secondTap.current) event.preventDefault()
              pull.current = null
              if (dragY > DISMISS_PX) onClose()
              else setDragY(0)
            }}
            onTouchCancel={() => { pull.current = null; setDragY(0) }}
            // A click beside the image (not the end of a drag) closes the viewer.
            onPointerDown={(event) => { pressAt.current = { x: event.clientX, y: event.clientY } }}
            onClick={(event) => {
              const press = pressAt.current
              if (!press || Math.hypot(event.clientX - press.x, event.clientY - press.y) >= 6) return
              // Hit-test by box: the zoom library turns off pointer events on the image.
              const box = (event.target as HTMLElement).closest('[data-slide]')?.querySelector('img')?.getBoundingClientRect()
              const onImage = box && event.clientX >= box.left && event.clientX <= box.right && event.clientY >= box.top && event.clientY <= box.bottom
              if (!onImage) onClose()
            }}
          >
            {images.map((image, index) => (
              <div key={image.storageKey} data-slide className={cn('relative size-full shrink-0 snap-center snap-always [--image-inset-x:0.5rem]', count > 1 && 'pointer-fine:[--image-inset-x:4rem]')}>
                {!image.url || image.error ? (
                  <div className={imageBox} style={imagePadding}>{placeholder(image)}</div>
                ) : index === current ? (
                  <TransformWrapper
                    ref={zoom}
                    minScale={1}
                    maxScale={MAX_SCALE}
                    centerOnInit
                    limitToBounds
                    centerZoomedOut
                    smooth={!reducedMotion}
                    zoomAnimation={{ disabled: reducedMotion }}
                    autoAlignment={{ animationTime, velocityAlignmentTime: animationTime }}
                    velocityAnimation={{ disabled: reducedMotion }}
                    doubleClick={{ mode: 'toggle', step: 1, animationTime }}
                    // Per unit of wheel delta: one mouse notch (~100) ≈ +0.8×; a trackpad
                    // pinch sends many small deltas and stays controllable.
                    wheel={{ step: 0.008 }}
                    pinch={{ step: 5 }}
                    // At fit size a drag belongs to the scroller (next image, swipe down).
                    panning={{ velocityDisabled: true, disabled: !zoomed }}
                    onTransform={(_ref, next) => setZoomScale(next.scale)}
                  >
                    <TransformComponent wrapperStyle={{ position: 'absolute', inset: 0, width: '100%', height: '100%' }} contentStyle={{ width: '100%', height: '100%', ...imagePadding }} contentClass={imageBox}>
                      {renderImage(image)}
                    </TransformComponent>
                  </TransformWrapper>
                ) : (
                  <div className={imageBox} style={imagePadding}>{renderImage(image)}</div>
                )}
              </div>
            ))}
          </div>

          {count > 1 ? (
            <>
              <IconButton label="Previous image" disabled={current === 0} onClick={() => go(current - 1)}
                className="absolute inset-y-0 left-3 my-auto size-10 bg-white/10 disabled:opacity-0 pointer-coarse:hidden"><ChevronLeftIcon className="size-5" /></IconButton>
              <IconButton label="Next image" disabled={current === count - 1} onClick={() => go(current + 1)}
                className="absolute inset-y-0 right-3 my-auto size-10 bg-white/10 disabled:opacity-0 pointer-coarse:hidden"><ChevronRightIcon className="size-5" /></IconButton>
            </>
          ) : null}
        </div>

        {count > 1 ? (
          <div className="shrink-0 overflow-x-auto px-3 pt-2 pb-3 [scrollbar-width:none]" style={chrome}>
            <div ref={strip} className="mx-auto flex w-max gap-1.5">
              {images.map((image, index) => (
                <button key={image.storageKey} type="button" aria-label={image.fileName} aria-current={index === current ? 'true' : undefined}
                  onClick={() => go(index)}
                  className={cn('size-11 shrink-0 overflow-hidden rounded-md opacity-45 outline-none transition-opacity hover:opacity-80 focus-visible:ring-2 focus-visible:ring-white',
                    index === current && 'opacity-100 ring-2 ring-white')}>
                  {image.url && !image.error ? <img src={image.url} alt="" draggable={false} loading="lazy" className="size-full object-cover" /> : <span className="block size-full bg-white/10" />}
                </button>
              ))}
            </div>
          </div>
        ) : null}
      </DialogContent>
    </Dialog>
  )
}
