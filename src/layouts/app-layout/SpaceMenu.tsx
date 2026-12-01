import type { ReactElement } from 'react'
import { BellIcon, BellOffIcon, CheckCheckIcon, LogOutIcon, Settings2Icon, UserPlusIcon } from 'lucide-react'
import { ContextMenu as ContextMenuPrimitive } from '@base-ui/react/context-menu'
import { ContextMenu, ContextMenuContent } from '@/components/ui/context-menu'
import { DropdownMenuItem, DropdownMenuSeparator } from '@/components/ui/dropdown-menu'
import { useServerRole } from '../../hooks/useServerRole'
import { canInviteUsers } from '../../lib/permissions'
import { useUiStore } from '../../stores/uiStore'
import type { Server } from '../../types/domain'

export type SpaceAction = 'read' | 'invite' | 'manage' | 'leave'

/**
 * Everything you can do with a space, shared by the rail's right-click menu
 * and the dropdown on the space name. Mounted only while a menu is open.
 */
export function SpaceMenuItems({ server, unread, onAction }: {
  server: Server
  unread: boolean
  onAction: (action: SpaceAction) => void
}) {
  const role = useServerRole(server.id)
  const muted = useUiStore((s) => Boolean(s.mutedServers[server.id]))
  const toggleMutedServer = useUiStore((s) => s.toggleMutedServer)
  return <>
    {unread ? <DropdownMenuItem onClick={() => onAction('read')}><CheckCheckIcon />Mark as read</DropdownMenuItem> : null}
    <DropdownMenuItem onClick={() => toggleMutedServer(server.id)}>
      {muted ? <BellIcon /> : <BellOffIcon />}{muted ? 'Unmute space' : 'Mute space'}
    </DropdownMenuItem>
    {role && canInviteUsers(role, server.invitePolicy) ? (
      <DropdownMenuItem onClick={() => onAction('invite')}><UserPlusIcon />Invite people</DropdownMenuItem>
    ) : null}
    {role === 'Owner' || role === 'Moderator' ? (
      <DropdownMenuItem onClick={() => onAction('manage')}><Settings2Icon />Space settings</DropdownMenuItem>
    ) : null}
    <DropdownMenuSeparator />
    <DropdownMenuItem variant="destructive" disabled={role === 'Owner'} onClick={() => onAction('leave')}>
      <LogOutIcon />{role === 'Owner' ? 'Transfer ownership to leave' : 'Leave space'}
    </DropdownMenuItem>
  </>
}

/** Right-click (or long-press) a space for its menu. */
export function SpaceContextMenu({ server, unread, onAction, children }: {
  server: Server
  unread: boolean
  onAction: (serverId: number, action: SpaceAction) => void
  children: ReactElement
}) {
  return (
    <ContextMenu>
      <ContextMenuPrimitive.Trigger render={children} />
      <ContextMenuContent className="w-56">
        <p className="truncate px-1.5 py-1 text-xs font-medium text-muted-foreground">{server.name}</p>
        <SpaceMenuItems server={server} unread={unread} onAction={(action) => onAction(server.id, action)} />
      </ContextMenuContent>
    </ContextMenu>
  )
}
