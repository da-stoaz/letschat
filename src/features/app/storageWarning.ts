/** 0 below 90% (or with no limit), else the warning step the usage has reached. */
export function warningLevel(usedBytes: number | null | undefined, limitBytes: number): 0 | 90 | 95 {
  if (usedBytes == null || limitBytes <= 0) return 0
  const share = usedBytes / limitBytes
  if (share >= 0.95) return 95
  return share >= 0.9 ? 90 : 0
}

/** Show unless dismissed at this step or a higher one. */
export function shouldShow(level: number, dismissedLevel: number): boolean {
  return level > 0 && level > dismissedLevel
}

export function usedPercent(usedBytes: number, limitBytes: number): number {
  return Math.min(100, Math.floor((usedBytes / limitBytes) * 100))
}
