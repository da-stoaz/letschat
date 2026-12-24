export type ProgressSample = { atMs: number; bytes: number }

const WINDOW_MS = 10_000
const MIN_SPAN_MS = 2_000

/** Adds a sample and drops old ones. Fewer bytes than before (a part starts over) begins a new measurement. */
export function addSample(samples: ProgressSample[], next: ProgressSample): ProgressSample[] {
  const last = samples.at(-1)
  if (last && next.bytes < last.bytes) return [next]
  return [...samples.filter((sample) => next.atMs - sample.atMs <= WINDOW_MS), next]
}

/** Average bytes per second over the window, or null until there is enough to go on. */
export function transferRate(samples: ProgressSample[]): number | null {
  const first = samples[0]
  const last = samples.at(-1)
  if (!first || !last || last.atMs - first.atMs < MIN_SPAN_MS) return null
  return ((last.bytes - first.bytes) * 1000) / (last.atMs - first.atMs)
}

/** Rounded up and coarse, so it counts down calmly instead of jumping. */
export function formatTimeLeft(seconds: number): string {
  if (seconds < 10) return 'a few seconds left'
  if (seconds <= 55) return `${Math.ceil(seconds / 5) * 5} s left`
  const minutes = Math.ceil(seconds / 60)
  if (minutes < 60) return `${minutes} min left`
  const rest = minutes % 60
  return `${Math.floor(minutes / 60)} h${rest ? ` ${rest} min` : ''} left`
}
