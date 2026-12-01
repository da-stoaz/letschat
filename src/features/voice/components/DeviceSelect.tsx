import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { cn } from '@/lib/utils'

/**
 * Picks a microphone, speaker or camera. Shared by Settings and the call
 * controls so both look and behave the same. A remembered device that is no
 * longer connected shows as "System default".
 */
export function DeviceSelect({ id, devices, value, disabled, onChange, className }: {
  id?: string
  devices: { deviceId: string; label: string }[]
  value: string | null
  disabled?: boolean
  onChange: (deviceId: string) => void
  className?: string
}) {
  const items = [
    ...(devices.some((device) => device.deviceId === 'default') ? [] : [{ value: 'default', label: 'System default' }]),
    ...devices.map((device) => ({ value: device.deviceId, label: device.label })),
  ]
  const current = items.some((item) => item.value === value) ? value! : 'default'
  return (
    <Select items={items} value={current} disabled={disabled} onValueChange={(next) => { if (next) onChange(next) }}>
      <SelectTrigger id={id} className={cn('w-full min-w-0', className)}><SelectValue>
        {/* The trigger makes the value a flex box, so ellipsis needs its own span. */}
        {(selected: string) => <span className="truncate">{items.find((item) => item.value === selected)?.label}</span>}
      </SelectValue></SelectTrigger>
      <SelectContent alignItemWithTrigger={false}>
        {items.map((item) => <SelectItem key={item.value} value={item.value}>{item.label}</SelectItem>)}
      </SelectContent>
    </Select>
  )
}
