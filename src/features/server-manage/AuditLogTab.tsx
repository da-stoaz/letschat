import { useMemo, useState } from 'react'
import { ScrollTextIcon } from 'lucide-react'
import { useAuditLogStore } from '../../stores/auditLogStore'
import { useUsersStore } from '../../stores/usersStore'
import type { SpaceAuditEntry, User } from '../../types/domain'
import { userInitials } from '../../layouts/app-layout/helpers'
import { UserContextMenu } from '../users/UserMenu'
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { AUDIT_CATEGORY_LABELS, auditCategory, describeAuditEntry, type AuditCategory } from './auditLog'
import { formatMemberSince, matchesSearch } from './helpers'
import { ListSearchInput } from './ListSearchInput'

const EMPTY: SpaceAuditEntry[] = []

function personName(user: User | undefined, fallback: string): string {
  return user?.displayName || user?.username || fallback
}

export function AuditLogTab({ serverId }: { serverId: number }) {
  const entries = useAuditLogStore((s) => s.entriesByServer[serverId] ?? EMPTY)
  const usersByIdentity = useUsersStore((s) => s.byIdentity)
  const [query, setQuery] = useState('')
  const [category, setCategory] = useState<AuditCategory | 'all'>('all')

  const rows = useMemo(
    () =>
      entries.map((entry) => {
        const actor = usersByIdentity[entry.actorIdentity]
        const actorName = personName(
          actor,
          entry.action === 'space.unlist_by_admin' ? 'Instance admin' : entry.actorIdentity.slice(0, 12),
        )
        const targetUser = entry.targetIdentity ? usersByIdentity[entry.targetIdentity] : undefined
        const targetName = targetUser
          ? personName(targetUser, '')
          : entry.targetUsername
            ? `@${entry.targetUsername}`
            : 'someone'
        return { entry, actor, actorName, text: describeAuditEntry(entry, targetName) }
      }),
    [entries, usersByIdentity],
  )

  const filtered = rows.filter(
    (row) =>
      (category === 'all' || auditCategory(row.entry.action) === category) &&
      matchesSearch(query, row.actorName, row.text, row.actor?.username ?? ''),
  )

  return (
    <Card className="flex h-full min-h-0 flex-col border-border/70 bg-background/40">
      <CardHeader className="space-y-0">
        <CardTitle className="text-base">Audit log</CardTitle>
      </CardHeader>
      <CardContent className="flex min-h-0 flex-1 flex-col gap-3 pt-0">
        {entries.length > 0 ? (
          <div className="flex flex-wrap items-center gap-2">
            <div className="min-w-45 flex-1">
              <ListSearchInput value={query} onChange={setQuery} placeholder="Search by person or change…" />
            </div>
            <Select value={category} onValueChange={(v) => setCategory(v as typeof category)}>
              <SelectTrigger className="h-9 w-44" aria-label="Filter by kind of change">
                <SelectValue>{category === 'all' ? 'All changes' : AUDIT_CATEGORY_LABELS[category]}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All changes</SelectItem>
                {(Object.keys(AUDIT_CATEGORY_LABELS) as AuditCategory[]).map((key) => (
                  <SelectItem key={key} value={key}>{AUDIT_CATEGORY_LABELS[key]}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        ) : null}

        <ScrollArea className="h-full pr-2">
          {entries.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-2 py-16 text-center">
              <ScrollTextIcon className="size-8 text-muted-foreground/50" />
              <p className="text-sm font-medium">No changes recorded yet</p>
            </div>
          ) : filtered.length === 0 ? (
            <p className="py-10 text-center text-sm text-muted-foreground">No changes match these filters.</p>
          ) : (
            <ul className="space-y-1.5">
              {filtered.map(({ entry, actor, actorName, text }) => (
                <li key={entry.id} className="flex items-start gap-3 rounded-lg px-2.5 py-2 hover:bg-muted/30">
                  <UserContextMenu identity={actor ? entry.actorIdentity : undefined}>
                    <Avatar className="mt-0.5 size-8 shrink-0 rounded-full">
                      {actor?.avatarUrl ? <AvatarImage src={actor.avatarUrl} alt={actorName} /> : null}
                      <AvatarFallback className="rounded-full bg-primary/10 text-[11px]">
                        {userInitials(actorName)}
                      </AvatarFallback>
                    </Avatar>
                  </UserContextMenu>
                  <div className="min-w-0 flex-1">
                    <p className="text-sm">
                      <span className="font-medium">{actorName}</span> {text}
                    </p>
                    <p className="text-xs text-muted-foreground">{formatMemberSince(entry.createdAt)}</p>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </ScrollArea>
      </CardContent>
    </Card>
  )
}
