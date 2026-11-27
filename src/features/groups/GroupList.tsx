import { useMemo, useState } from 'react'
import { useMatch, useNavigate } from 'react-router-dom'
import { PlusIcon, UsersIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useGroupStore } from '../../stores/groupStore'
import { parseMessageAttachments } from '../chat/attachmentPayload'
import { GroupPickerDialog } from './GroupPickerDialog'
import { useGroupLabels } from './people'

function preview(content: string): string {
  const { text, attachments } = parseMessageAttachments(content)
  return text.trim() || (attachments.length > 0 ? 'Attachment' : '')
}

/** Groups in the Messages sidebar, most recently active first. */
export function GroupList() {
  const navigate = useNavigate()
  const activeGroupId = Number(useMatch('/app/group/:groupId')?.params.groupId ?? 0) || null
  const groups = useGroupStore((s) => s.groups)
  const messagesByGroup = useGroupStore((s) => s.messagesByGroup)
  const unreadByGroup = useGroupStore((s) => s.unreadByGroup)
  const labels = useGroupLabels()
  const [creating, setCreating] = useState(false)
  const supported = useGroupStore((s) => s.supported)

  const rows = useMemo(() => groups
    .map((group) => {
      const last = messagesByGroup[group.id]?.at(-1) ?? null
      return { group, last, activeAt: last?.sentAt ?? group.createdAt }
    })
    .sort((a, b) => b.activeAt.localeCompare(a.activeAt)), [groups, messagesByGroup])

  // An older server without group DMs: no section at all.
  if (!supported) return null

  return (
    <section className="space-y-1" aria-label="Groups">
      <div className="flex items-center justify-between px-1">
        <h3 className="text-xs font-medium text-muted-foreground">Groups</h3>
        <Button size="icon-xs" variant="ghost" aria-label="New group" title="New group" onClick={() => setCreating(true)}>
          <PlusIcon className="size-3.5" />
        </Button>
      </div>
      {rows.map(({ group, last }) => {
        const unread = unreadByGroup[group.id] ?? 0
        return (
          <Button
            key={group.id}
            className="h-auto w-full min-w-0 justify-start gap-2 overflow-hidden rounded-lg py-2 pr-2"
            variant={activeGroupId === group.id ? 'secondary' : 'ghost'}
            onClick={() => navigate(`/app/group/${group.id}`)}
          >
            <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-primary/10">
              <UsersIcon className="size-4" />
            </span>
            <span className="min-w-0 flex-1 text-left">
              <span className="block truncate text-sm font-medium">{labels[group.id]}</span>
              {last ? <span className="block truncate text-xs text-muted-foreground">{preview(last.content)}</span> : null}
            </span>
            {unread > 0 ? (
              <span className="inline-flex min-w-5 justify-center rounded-full bg-primary px-1.5 py-0.5 text-[10px] font-medium text-primary-foreground">{unread}</span>
            ) : null}
          </Button>
        )
      })}
      <GroupPickerDialog open={creating} onOpenChange={setCreating} mode={{ kind: 'create' }} />
    </section>
  )
}
