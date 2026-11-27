import { UsersIcon, Volume2Icon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import type { GroupRowData } from './people'

export function GroupRow({ row, active, onOpen }: { row: GroupRowData; active: boolean; onOpen: () => void }) {
  return (
    <Button
      className="h-auto w-full min-w-0 justify-start gap-2 overflow-hidden rounded-lg py-2 pr-2"
      variant={active ? 'secondary' : 'ghost'}
      onClick={onOpen}
    >
      <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-primary/10">
        <UsersIcon className="size-4" />
      </span>
      <span className="min-w-0 flex-1 text-left">
        <span className="block truncate text-sm font-medium">{row.label}</span>
        {row.preview ? <span className="block truncate text-xs text-muted-foreground">{row.preview}</span> : null}
      </span>
      {row.inCall ? (
        <span className="inline-flex items-center gap-1 rounded-md bg-muted/70 px-1.5 py-0.5 text-[11px] text-foreground" title="In call">
          <Volume2Icon className="size-3" />
        </span>
      ) : null}
      {row.unread > 0 ? (
        <span className="inline-flex min-w-5 justify-center rounded-full bg-primary px-1.5 py-0.5 text-[10px] font-medium text-primary-foreground">{row.unread}</span>
      ) : null}
    </Button>
  )
}
