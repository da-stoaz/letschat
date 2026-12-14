/** Used bytes against a limit; turns red from 90%. Renders nothing without a limit. */
export function StorageMeter({ label, usedBytes, limitBytes }: { label: string; usedBytes: number; limitBytes: number }) {
  if (limitBytes <= 0) return null
  const share = Math.min(1, usedBytes / limitBytes)
  return (
    <div
      role="meter"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(share * 100)}
      className="h-2 overflow-hidden rounded-full bg-muted"
    >
      <div className={share >= 0.9 ? 'h-full bg-destructive' : 'h-full bg-primary'} style={{ width: `${share * 100}%` }} />
    </div>
  )
}
