import type { ReactElement } from 'react'
import { BellIcon, BellOffIcon, CheckCheckIcon, LogOutIcon, PencilIcon, Settings2Icon, UserPlusIcon } from 'lucide-react'
import { useNavigate } from 'react-router-dom'
import { ContextMenu as ContextMenuPrimitive } from '@base-ui/react/context-menu'
import { ContextMenu, ContextMenuContent } from '@/components/ui/context-menu'
import { DropdownMenuItem, DropdownMenuSeparator } from '@/components/ui/dropdown-menu'
import { useSpaceStanding } from '../../hooks/useSpaceStanding'
import { canInviteUsers, canOpenSpaceSettings, hasPermission, MANAGE_CHANNELS } from '../../lib/permissions'
import { reducers } from '../../lib/spacetimedb'
import { useUiStore } from '../../stores/uiStore'
import type { Channel, Server } from '../../types/domain'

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
  const standing = useSpaceStanding(server.id)
  const isOwner = standing?.isOwner ?? false
  const muted = useUiStore((s) => Boolean(s.mutedServers[server.id]))
  const toggleMutedServer = useUiStore((s) => s.toggleMutedServer)
  return <>
    {unread ? <DropdownMenuItem onClick={() => onAction('read')}><CheckCheckIcon />Mark as read</DropdownMenuItem> : null}
    <DropdownMenuItem onClick={() => toggleMutedServer(server.id)}>
      {muted ? <BellIcon /> : <BellOffIcon />}{muted ? 'Unmute space' : 'Mute space'}
    </DropdownMenuItem>
    {canInviteUsers(standing, server.invitePolicy) ? (
      <DropdownMenuItem onClick={() => onAction('invite')}><UserPlusIcon />Invite people</DropdownMenuItem>
    ) : null}
    {canOpenSpaceSettings(standing) ? (
      <DropdownMenuItem onClick={() => onAction('manage')}><Settings2Icon />Space settings</DropdownMenuItem>
    ) : null}
    <DropdownMenuSeparator />
    <DropdownMenuItem variant="destructive" disabled={isOwner} onClick={() => onAction('leave')}>
      <LogOutIcon />{isOwner ? 'Transfer ownership to leave' : 'Leave space'}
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

function ChannelMenuItems({ channel }: { channel: Channel }) {
  const navigate = useNavigate()
  const standing = useSpaceStanding(channel.serverId)
  const unread = useUiStore((s) => (s.unreadByChannel[channel.id] ?? 0) > 0)
  const muted = useUiStore((s) => Boolean(s.mutedChannels[channel.id]))
  const { clearUnread, toggleMutedChannel } = useUiStore.getState()
  return <>
    <p className="truncate px-1.5 py-1 text-xs font-medium text-muted-foreground">{channel.name}</p>
    {unread ? <DropdownMenuItem onClick={() => {
      clearUnread(channel.id)
      reducers.markChannelRead(channel.id).catch(() => undefined)
    }}><CheckCheckIcon />Mark as read</DropdownMenuItem> : null}
    <DropdownMenuItem onClick={() => toggleMutedChannel(channel.id)}>
      {muted ? <BellIcon /> : <BellOffIcon />}{muted ? 'Unmute channel' : 'Mute channel'}
    </DropdownMenuItem>
    {hasPermission(standing, MANAGE_CHANNELS) ? <>
      <DropdownMenuSeparator />
      <DropdownMenuItem onClick={() => navigate(`/app/${channel.serverId}/manage`, { state: { tab: 'channels' } })}>
        <PencilIcon />Edit channel
      </DropdownMenuItem>
    </> : null}
  </>
}

/** Right-click (or long-press) a channel in the sidebar for its menu. */
export function ChannelContextMenu({ channel, children }: { channel: Channel; children: ReactElement }) {
  return (
    <ContextMenu>
      <ContextMenuPrimitive.Trigger render={children} />
      <ContextMenuContent className="w-52">
        <ChannelMenuItems channel={channel} />
      </ContextMenuContent>
    </ContextMenu>
  )
}
