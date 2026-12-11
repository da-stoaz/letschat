import { use, useState, type ReactElement, type ReactNode } from 'react'
import { useNavigate } from 'react-router-dom'
import { Track } from 'livekit-client'
import { toast } from 'sonner'
import { BanIcon, BellIcon, BellOffIcon, CheckIcon, ClockIcon, CrownIcon, HammerIcon, MessageSquareIcon, PencilIcon, PhoneIcon, ShieldCheckIcon, TimerOffIcon, UserMinusIcon, UserPlusIcon } from 'lucide-react'
import { ContextMenu as ContextMenuPrimitive } from '@base-ui/react/context-menu'
import { ContextMenu, ContextMenuContent } from '@/components/ui/context-menu'
import {
  DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuRadioGroup,
  DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar'
import { PresenceDot } from '@/components/user/PresenceDot'
import { ConfirmActionDialog } from '@/components/ConfirmActionDialog'
import { useSpaceStanding } from '../../hooks/useSpaceStanding'
import { useUserPresentation } from '../../hooks/useUserPresentation'
import { BAN_MEMBERS, hasPermission, KICK_MEMBERS, MANAGE_ROLES, outranks, TIMEOUT_MEMBERS, type Standing } from '../../lib/permissions'
import { useSpaceRolesStore } from '../../stores/spaceRolesStore'
import { userInitials } from '../../layouts/app-layout/helpers'
import { useLiveKitRoom } from '../../lib/livekit'
import { reducers } from '../../lib/spacetimedb'
import { useCallAudioStore, participantVolume } from '../../stores/callAudioStore'
import { useConnectionStore } from '../../stores/connectionStore'
import { useDmVoiceSessionStore } from '../../stores/dmVoiceSessionStore'
import { isBlockedBy, useFriendsStore } from '../../stores/friendsStore'
import { useGroupStore } from '../../stores/groupStore'
import { useUiStore } from '../../stores/uiStore'
import { useVoiceSessionStore } from '../../stores/voiceSessionStore'
import { useVoiceStore } from '../../stores/voiceStore'
import { VolumeSlider } from '../voice/components/CallVolumeMixer'
import type { ServerMemberWithUser } from '../../stores/membersStore'
import { isTimedOut, SpaceMenuContext, UserMenuExtrasContext, type SpaceMenu } from './userMenuContext'

const key = (identity: string) => identity.trim().toLowerCase()

/** True when `identity` is someone else in the call this client is connected to. */
function useInMyCall(identity: string) {
  const channelId = useVoiceSessionStore(s => s.joinedChannelId)
  const partner = useDmVoiceSessionStore(s => s.joinedPartnerIdentity)
  const groupId = useVoiceSessionStore(s => s.joinedGroupId)
  const inGroup = useGroupStore(s => groupId !== null
    && (s.voiceByGroup[groupId] ?? []).some(p => key(p.userIdentity) === key(identity)))
  const inChannel = useVoiceStore(s => channelId !== null
    && (s.participantsByChannel[channelId] ?? []).some(p => key(p.userIdentity) === key(identity)))
  return inChannel || inGroup || (partner !== null && key(partner) === key(identity))
}

function VolumeControls({ identity }: { identity: string }) {
  const voiceRoom = useVoiceSessionStore(s => s.room)
  const dmRoom = useDmVoiceSessionStore(s => s.room)
  const { remoteParticipants } = useLiveKitRoom(voiceRoom ?? dmRoom)
  const preferences = useCallAudioStore()
  const participant = remoteParticipants.find(p => key(p.identity) === key(identity))
  const hasStreamAudio = Boolean(participant?.getTrackPublication(Track.Source.ScreenShareAudio))
  return <div className="space-y-2 px-2 py-1.5">
    <VolumeSlider label="User volume" value={participantVolume(preferences, identity, 'voice')}
      onChange={volume => preferences.setParticipantVolume(identity, 'voice', volume)} />
    {hasStreamAudio ? <VolumeSlider label="Stream volume" value={participantVolume(preferences, identity, 'screen')}
      onChange={volume => preferences.setParticipantVolume(identity, 'screen', volume)} /> : null}
  </div>
}

const STATUS_LABEL = { online: 'Online', away: 'Away', offline: 'Offline' } as const
/** The person's most-used actions, as buttons right under their name. */
const PRIMARY = 'flex-1 justify-center bg-secondary py-1.5 font-medium'

function run(action: Promise<unknown>, fallback: string) {
  action.catch(error => toast.error(error instanceof Error ? error.message : fallback))
}

/** Roles `actor` may give or take: those below their own highest role. */
function RoleItems({ member, actor, target }: { member: ServerMemberWithUser; actor: Standing; target: Standing }) {
  const roles = useSpaceRolesStore(s => s.rolesByServer[member.serverId])
  const assignable = (roles ?? []).filter(role => role.position < actor.top)
  if (assignable.length === 0) return <DropdownMenuItem disabled>No roles you can assign</DropdownMenuItem>
  return assignable.map(role => (
    <DropdownMenuCheckboxItem key={role.id} closeOnClick={false} checked={target.roleIds.includes(role.id)}
      onCheckedChange={held => run(reducers.setMemberSpaceRole(member.userIdentity, role.id, held), 'Could not change the role.')}>
      <span className="size-2.5 shrink-0 rounded-full bg-muted-foreground" style={role.color ? { background: role.color } : undefined} />
      {role.name}
    </DropdownMenuCheckboxItem>
  ))
}

/** Moderator actions on `member`, limited to what `actor` may do to them. */
function ModerationItems({ member, space, actor, target }: {
  member: ServerMemberWithUser; space: SpaceMenu; actor: Standing; target: Standing
}) {
  const rolesSupported = useSpaceRolesStore(s => s.supported)
  return (
    <DropdownMenuGroup>
      <DropdownMenuLabel>Moderation</DropdownMenuLabel>
      {!hasPermission(actor, TIMEOUT_MEMBERS) ? null : isTimedOut(member) ? (
        <DropdownMenuItem onClick={() => space.onRemoveTimeout(member)}><TimerOffIcon />Remove timeout</DropdownMenuItem>
      ) : (
        <DropdownMenuItem onClick={() => space.onTimeout(member)}><ClockIcon />Timeout</DropdownMenuItem>
      )}
      {hasPermission(actor, KICK_MEMBERS) ? (
        <DropdownMenuItem variant="destructive" onClick={() => space.onKick(member)}><UserMinusIcon />Kick</DropdownMenuItem>
      ) : null}
      {hasPermission(actor, BAN_MEMBERS) ? (
        <DropdownMenuItem variant="destructive" onClick={() => space.onBan(member)}><HammerIcon />Ban</DropdownMenuItem>
      ) : null}
      {rolesSupported && hasPermission(actor, MANAGE_ROLES) ? (
        <DropdownMenuSub>
          <DropdownMenuSubTrigger><ShieldCheckIcon />Roles</DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="w-52">
            <RoleItems member={member} actor={actor} target={target} />
            {actor.isOwner ? <>
              <DropdownMenuSeparator />
              <DropdownMenuItem onClick={() => space.onTransferOwnership(member)}><CrownIcon />Transfer ownership</DropdownMenuItem>
            </> : null}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      ) : !rolesSupported && actor.isOwner ? (
        <DropdownMenuSub>
          <DropdownMenuSubTrigger><ShieldCheckIcon />Role</DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="w-48">
            <DropdownMenuRadioGroup value={member.role} onValueChange={(role: 'Member' | 'Moderator') => space.onSetRole(member, role)}>
              <DropdownMenuRadioItem closeOnClick value="Member">Member</DropdownMenuRadioItem>
              <DropdownMenuRadioItem closeOnClick value="Moderator">Moderator</DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
            <DropdownMenuSeparator />
            <DropdownMenuItem onClick={() => space.onTransferOwnership(member)}><CrownIcon />Transfer ownership</DropdownMenuItem>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      ) : null}
    </DropdownMenuGroup>
  )
}

/** The most-used action for this person: edit yourself, message/call a friend, or befriend. */
function PrimaryActions({ identity, isSelf }: { identity: string; isSelf: boolean }) {
  const navigate = useNavigate()
  const friend = useFriendsStore(s => s.friends.find(f => key(f.userA) === key(identity) || key(f.userB) === key(identity)))
  let actions: React.ReactNode
  if (isSelf) {
    actions = <DropdownMenuItem className={PRIMARY} onClick={() => navigate('/app/settings')}><PencilIcon />Edit profile</DropdownMenuItem>
  } else if (friend?.status === 'Accepted') {
    actions = <>
      <DropdownMenuItem className={PRIMARY} onClick={() => navigate(`/app/dm/${identity}`)}><MessageSquareIcon />Message</DropdownMenuItem>
      <DropdownMenuItem className={PRIMARY} onClick={() => navigate(`/app/dm/${identity}`, { state: { startCall: true } })}><PhoneIcon />Call</DropdownMenuItem>
    </>
  } else if (friend && key(friend.requestedBy) === key(identity)) {
    actions = <DropdownMenuItem className={PRIMARY} onClick={() => run(reducers.acceptFriendRequest(identity), 'Could not accept the request.')}>
      <CheckIcon />Accept friend request
    </DropdownMenuItem>
  } else if (friend) {
    actions = <DropdownMenuItem className={PRIMARY} disabled><UserPlusIcon />Friend request sent</DropdownMenuItem>
  } else {
    actions = <DropdownMenuItem className={PRIMARY} onClick={() => run(reducers.sendFriendRequest(identity), 'Could not send the request.')}>
      <UserPlusIcon />Add friend
    </DropdownMenuItem>
  }
  return <div className="flex gap-1 px-1 pb-1">{actions}</div>
}

/** Mounted only while the menu is open, so closed menus cost no store subscriptions. */
function UserMenuBody({ identity, onBlock }: { identity: string; onBlock: () => void }) {
  const user = useUserPresentation(identity)
  const self = useConnectionStore(s => s.identity)
  const blocked = useFriendsStore(s => isBlockedBy(s.blocked, identity))
  const inCall = useInMyCall(identity)
  const muted = useUiStore(s => Boolean(s.mutedUsers[key(identity)]))
  const toggleMutedUser = useUiStore(s => s.toggleMutedUser)
  const isSelf = self !== null && key(self) === key(identity)
  const space = use(SpaceMenuContext)
  const extras = use(UserMenuExtrasContext)?.(identity) ?? null
  const member = space?.members.find(m => key(m.userIdentity) === key(identity))
  const actor = useSpaceStanding(space?.serverId ?? null)
  const target = useSpaceStanding(member ? member.serverId : null, identity)
  const roleNames = useSpaceRolesStore(s => member ? (s.rolesByServer[member.serverId] ?? [])
    .filter(role => target?.roleIds.includes(role.id)).map(role => role.name).join(', ') : '')
  // UX only: the reducers enforce the same rule (act only on members below your highest role).
  const canModerate = !isSelf && actor !== null && target !== null && outranks(actor, target)
    && [KICK_MEMBERS, BAN_MEMBERS, TIMEOUT_MEMBERS, MANAGE_ROLES].some(bit => hasPermission(actor, bit))
  const roleLabel = target?.isOwner ? 'Owner' : roleNames || (target?.legacyModerator ? 'Moderator' : 'Member')

  const joined = member ? new Date(member.joinedAt).toLocaleDateString(undefined, { dateStyle: 'medium' }) : null

  return <>
    <div className="flex items-center gap-3 p-2">
      <Avatar size="lg" className="rounded-full">
        {user.avatarUrl ? <AvatarImage src={user.avatarUrl} alt={user.displayName} /> : null}
        <AvatarFallback className="rounded-full bg-primary/10">{userInitials(user.displayName)}</AvatarFallback>
        <PresenceDot status={user.status} className="absolute right-0 bottom-0 size-3 ring-2 ring-popover" />
      </Avatar>
      <div className="min-w-0">
        <p className="truncate text-sm font-semibold">{user.displayName}</p>
        <p className="truncate text-xs text-muted-foreground">@{user.username} · {STATUS_LABEL[user.status]}</p>
        {member ? <p className="truncate text-xs text-muted-foreground">{roleLabel} · Joined {joined}</p> : null}
      </div>
    </div>
    {blocked ? null : <PrimaryActions identity={identity} isSelf={isSelf} />}
    {isSelf ? null : <>
      {inCall ? <><DropdownMenuSeparator /><VolumeControls identity={identity} /></> : null}
      {canModerate && member && space && actor && target ? <><DropdownMenuSeparator /><ModerationItems member={member} space={space} actor={actor} target={target} /></> : null}
      {extras ? <><DropdownMenuSeparator />{extras}</> : null}
      <DropdownMenuSeparator />
      {/* Silences every notification from them: channel messages, DMs and call rings. */}
      <DropdownMenuItem onClick={() => toggleMutedUser(key(identity))}>
        {muted ? <BellIcon /> : <BellOffIcon />}{muted ? 'Unmute notifications' : 'Mute notifications'}
      </DropdownMenuItem>
      {blocked ? (
        <DropdownMenuItem onClick={() => run(reducers.unblockUser(identity), 'Could not unblock.')}><BanIcon />Unblock</DropdownMenuItem>
      ) : (
        <DropdownMenuItem variant="destructive" onClick={onBlock}><BanIcon />Block</DropdownMenuItem>
      )}
    </>}
  </>
}

// The menu and dialog are portaled, but React still bubbles their clicks to the
// trigger's ancestors (e.g. the voice channel button would join the channel).
const stop = (event: { stopPropagation: () => void }) => event.stopPropagation()

function BlockDialog({ identity, onClose }: { identity: string; onClose: () => void }) {
  const user = useUserPresentation(identity)
  return <span className="contents" onClick={stop}><ConfirmActionDialog open title={`Block ${user.displayName}?`}
    description="They will be removed from your friends and can't message or call you."
    action="Block" onClose={onClose} onConfirm={() => reducers.blockUser(identity)} /></span>
}

/**
 * Right-click (or long-press) a person to see their profile and act on them:
 * friend, message, call, block, their call volume and, inside a space, their
 * role and the moderator actions the viewer is allowed.
 */
export function UserContextMenu({ identity, children }: { identity: string | undefined; children: ReactElement }) {
  const [blocking, setBlocking] = useState(false)
  if (!identity) return children
  return <>
    <ContextMenu>
      {/* Bare trigger: the shadcn wrapper would overwrite the child's data-slot (e.g. avatar group styling). */}
      <ContextMenuPrimitive.Trigger render={children} />
      <ContextMenuContent className="w-64" onClick={stop}>
        <UserMenuBody identity={identity} onBlock={() => setBlocking(true)} />
      </ContextMenuContent>
    </ContextMenu>
    {blocking ? <BlockDialog identity={identity} onClose={() => setBlocking(false)} /> : null}
  </>
}

/** The same menu on a plain click: a message author, or a row's "…" button. */
export function UserMenuButton({ identity, className, label, align, children }: {
  identity: string; className?: string; label?: string; align?: 'start' | 'end'; children: ReactNode
}) {
  const [blocking, setBlocking] = useState(false)
  const [open, setOpen] = useState(false)
  return <>
    <DropdownMenu open={open} onOpenChange={setOpen}>
      {/* Right-click opens it too, like a member panel row. */}
      <DropdownMenuTrigger aria-label={label} className={className}
        onContextMenu={event => { event.preventDefault(); setOpen(true) }}>{children}</DropdownMenuTrigger>
      <DropdownMenuContent align={align} className="w-64" onClick={stop}>
        <UserMenuBody identity={identity} onBlock={() => setBlocking(true)} />
      </DropdownMenuContent>
    </DropdownMenu>
    {blocking ? <BlockDialog identity={identity} onClose={() => setBlocking(false)} /> : null}
  </>
}
