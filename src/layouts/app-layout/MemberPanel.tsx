import { useMemo } from 'react'
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar'
import { Badge } from '@/components/ui/badge'
import { ScrollArea } from '@/components/ui/scroll-area'
import { PresenceDot } from '@/components/user/PresenceDot'
import { UserContextMenu, UserMenuButton } from '../../features/users/UserMenu'
import { isTimedOut } from '../../features/users/spaceMenuContext'
import { useUserPresentation } from '../../hooks/useUserPresentation'
import { userInitials } from './helpers'
import { ClockIcon, MoreHorizontalIcon } from 'lucide-react'
import type { ServerMemberWithUser } from '../../stores/membersStore'

interface MemberPanelProps {
  showHeader?: boolean
  members: ServerMemberWithUser[]
  selfIdentity: string | null
}

const ROLE_ORDER = ['Owner', 'Moderator', 'Member'] as const

function MemberRow({ member, selfIdentity }: { member: ServerMemberWithUser; selfIdentity: string | null }) {
  const presentation = useUserPresentation(member.userIdentity)
  const displayName = member.user?.displayName || member.user?.username || presentation.displayName
  const username = member.user?.username || presentation.username
  const avatarUrl = member.user?.avatarUrl ?? presentation.avatarUrl
  const isSelf = selfIdentity?.toLowerCase() === member.userIdentity.toLowerCase()
  const timedOut = isTimedOut(member)

  return (
    <UserContextMenu identity={member.userIdentity}>
    <div
      className={`flex items-center gap-2 rounded-lg px-2 py-1.5 hover:bg-muted/40 group ${timedOut ? 'opacity-60' : ''}`}
    >
      <div className="relative">
        <Avatar size="sm" className="rounded-full">
          {avatarUrl ? <AvatarImage src={avatarUrl} alt={displayName} /> : null}
          <AvatarFallback className="rounded-full bg-primary/10 text-[10px]">{userInitials(displayName)}</AvatarFallback>
        </Avatar>
        {timedOut && (
          <ClockIcon className="absolute -bottom-0.5 -right-0.5 size-3 text-yellow-500 bg-card rounded-full" />
        )}
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          <p className="truncate text-sm">{displayName}</p>
          <PresenceDot status={presentation.status} className="size-1.5" />
        </div>
        <p className="truncate text-[11px] text-muted-foreground">@{username}</p>
      </div>
      {isSelf ? (
        <Badge variant="outline" className="text-[10px]">You</Badge>
      ) : (
        <UserMenuButton
          identity={member.userIdentity}
          align="end"
          label={`Actions for ${displayName}`}
          className="touch-visible size-6 rounded flex items-center justify-center opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 data-popup-open:opacity-100 hover:bg-muted transition-opacity"
        >
          <MoreHorizontalIcon className="size-3.5 text-muted-foreground" />
        </UserMenuButton>
      )}
    </div>
    </UserContextMenu>
  )
}

export function MemberPanel({ showHeader = true, members, selfIdentity }: MemberPanelProps) {
  const groupedMembers = useMemo(() => {
    const groups: Record<(typeof ROLE_ORDER)[number], ServerMemberWithUser[]> = {
      Owner: [],
      Moderator: [],
      Member: [],
    }

    for (const member of members) {
      groups[member.role].push(member)
    }

    for (const role of ROLE_ORDER) {
      groups[role].sort((left, right) => {
        const leftName = left.user?.displayName || left.user?.username || left.userIdentity
        const rightName = right.user?.displayName || right.user?.username || right.userIdentity
        return leftName.localeCompare(rightName)
      })
    }

    return groups
  }, [members])

  return (
    <aside className="h-full rounded-xl border border-border/70 bg-card/70 p-3">
      {showHeader ? <div className="mb-3 flex items-center justify-between">
        <h3 className="text-sm font-semibold">Members</h3>
        <Badge variant="secondary">{members.length}</Badge>
      </div> : null}

      <ScrollArea className={showHeader ? 'h-[calc(100%-2rem)] pr-1' : 'h-full pr-1'}>
        <div className="space-y-4">
          {ROLE_ORDER.map((role) => {
            const roleMembers = groupedMembers[role]
            if (roleMembers.length === 0) return null
            return (
              <section key={role} className="space-y-1.5">
                <p className="px-1 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">{role}s</p>
                {roleMembers.map((member) => (
                  <MemberRow
                    key={`${member.serverId}:${member.userIdentity}`}
                    member={member}
                    selfIdentity={selfIdentity}
                  />
                ))}
              </section>
            )
          })}
        </div>
      </ScrollArea>
    </aside>
  )
}
