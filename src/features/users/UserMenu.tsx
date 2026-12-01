import { useState, type ReactElement, type ReactNode } from 'react'
import { useNavigate } from 'react-router-dom'
import { Track } from 'livekit-client'
import { toast } from 'sonner'
import { BanIcon, CheckIcon, MessageSquareIcon, PhoneIcon, UserPlusIcon } from 'lucide-react'
import { ContextMenu as ContextMenuPrimitive } from '@base-ui/react/context-menu'
import { ContextMenu, ContextMenuContent } from '@/components/ui/context-menu'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar'
import { PresenceDot } from '@/components/user/PresenceDot'
import { ConfirmActionDialog } from '@/components/ConfirmActionDialog'
import { useUserPresentation } from '../../hooks/useUserPresentation'
import { userInitials } from '../../layouts/app-layout/helpers'
import { useLiveKitRoom } from '../../lib/livekit'
import { reducers } from '../../lib/spacetimedb'
import { useCallAudioStore, participantVolume } from '../../stores/callAudioStore'
import { useConnectionStore } from '../../stores/connectionStore'
import { useDmVoiceSessionStore } from '../../stores/dmVoiceSessionStore'
import { isBlockedBy, useFriendsStore } from '../../stores/friendsStore'
import { useGroupStore } from '../../stores/groupStore'
import { useVoiceSessionStore } from '../../stores/voiceSessionStore'
import { useVoiceStore } from '../../stores/voiceStore'
import { VolumeSlider } from '../voice/components/CallVolumeMixer'
import type { ServerMember } from '../../types/domain'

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

/** Mounted only while the menu is open, so closed menus cost no store subscriptions. */
function UserMenuBody({ identity, member, moderation, onBlock }: {
  identity: string; member?: ServerMember; moderation?: ReactNode; onBlock: () => void
}) {
  const navigate = useNavigate()
  const user = useUserPresentation(identity)
  const self = useConnectionStore(s => s.identity)
  const friend = useFriendsStore(s => s.friends.find(f => key(f.userA) === key(identity) || key(f.userB) === key(identity)))
  const blocked = useFriendsStore(s => isBlockedBy(s.blocked, identity))
  const inCall = useInMyCall(identity)
  const isSelf = self !== null && key(self) === key(identity)
  const accepted = friend?.status === 'Accepted'
  const incoming = friend?.status === 'Pending' && key(friend.requestedBy) === key(identity)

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
        {member ? <p className="truncate text-xs text-muted-foreground">{member.role} · Joined {joined}</p> : null}
      </div>
    </div>
    {isSelf || blocked ? null : <div className="flex gap-1 px-1 pb-1">
      {accepted ? <>
        <DropdownMenuItem className={PRIMARY} onClick={() => navigate(`/app/dm/${identity}`)}><MessageSquareIcon />Message</DropdownMenuItem>
        <DropdownMenuItem className={PRIMARY} onClick={() => navigate(`/app/dm/${identity}`, { state: { startCall: true } })}><PhoneIcon />Call</DropdownMenuItem>
      </> : incoming ? (
        <DropdownMenuItem className={PRIMARY} onClick={() => run(reducers.acceptFriendRequest(identity), 'Could not accept the request.')}>
          <CheckIcon />Accept friend request
        </DropdownMenuItem>
      ) : friend ? (
        <DropdownMenuItem className={PRIMARY} disabled><UserPlusIcon />Friend request sent</DropdownMenuItem>
      ) : (
        <DropdownMenuItem className={PRIMARY} onClick={() => run(reducers.sendFriendRequest(identity), 'Could not send the request.')}>
          <UserPlusIcon />Add friend
        </DropdownMenuItem>
      )}
    </div>}
    {isSelf ? null : <>
      {inCall ? <><DropdownMenuSeparator /><VolumeControls identity={identity} /></> : null}
      {moderation ? <><DropdownMenuSeparator />{moderation}</> : null}
      <DropdownMenuSeparator />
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

interface UserMenuProps {
  identity: string | undefined
  /** Their membership in the current space, shown as role and join date. */
  member?: ServerMember
  /** Extra items (e.g. moderator actions) appended below the social actions. */
  moderation?: ReactNode
}

/**
 * Right-click (or long-press) a person to see their profile and act on them:
 * friend, message, call, block, their call volume, and any `moderation` items.
 */
export function UserContextMenu({ identity, member, moderation, children }: UserMenuProps & { children: ReactElement }) {
  const [blocking, setBlocking] = useState(false)
  if (!identity) return children
  return <>
    <ContextMenu>
      {/* Bare trigger: the shadcn wrapper would overwrite the child's data-slot (e.g. avatar group styling). */}
      <ContextMenuPrimitive.Trigger render={children} />
      <ContextMenuContent className="w-64" onClick={stop}>
        <UserMenuBody identity={identity} member={member} moderation={moderation} onBlock={() => setBlocking(true)} />
      </ContextMenuContent>
    </ContextMenu>
    {blocking ? <BlockDialog identity={identity} onClose={() => setBlocking(false)} /> : null}
  </>
}

/** The same menu on a plain click: a message author, or a row's "…" button. */
export function UserMenuButton({ identity, member, moderation, className, label, align, children }: UserMenuProps & {
  identity: string; className?: string; label?: string; align?: 'start' | 'end'; children: ReactNode
}) {
  const [blocking, setBlocking] = useState(false)
  return <>
    <DropdownMenu>
      <DropdownMenuTrigger aria-label={label} className={className}>{children}</DropdownMenuTrigger>
      <DropdownMenuContent align={align} className="w-64" onClick={stop}>
        <UserMenuBody identity={identity} member={member} moderation={moderation} onBlock={() => setBlocking(true)} />
      </DropdownMenuContent>
    </DropdownMenu>
    {blocking ? <BlockDialog identity={identity} onClose={() => setBlocking(false)} /> : null}
  </>
}
