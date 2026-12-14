import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Outlet, useLocation, useNavigate, useParams } from 'react-router-dom'
import { Track } from 'livekit-client'
import { AWAY_AFTER_MS, type UserPresenceStatus } from '../hooks/useUserPresentation'
import { useChannelsStore } from '../stores/channelsStore'
import { useConnectionStore } from '../stores/connectionStore'
import { StorageWarningBanner } from '../features/app/StorageWarningBanner'
import { useDmStore } from '../stores/dmStore'
import { useGroupStore } from '../stores/groupStore'
import { useFriendsStore } from '../stores/friendsStore'
import { useMembersStore } from '../stores/membersStore'
import { useServersStore } from '../stores/serversStore'
import { useUiStore } from '../stores/uiStore'
import { useUsersStore } from '../stores/usersStore'
import { useDmVoiceStore } from '../stores/dmVoiceStore'
import { useDmVoiceSessionStore } from '../stores/dmVoiceSessionStore'
import { usePresenceStore } from '../stores/presenceStore'
import { useVoiceSessionStore } from '../stores/voiceSessionStore'
import { useVoiceStore } from '../stores/voiceStore'
import { normalizeIdentity } from './app-layout/helpers'
import { useIncomingDmRing } from '../features/dm/hooks/useIncomingDmRing'
import { formatDmPreview } from '../features/dm/systemMessages'
import { useLiveKitRoom } from '../lib/livekit'
import { reducers } from '../lib/spacetimedb'
import { syncUnreadBadgeCount } from '../lib/notifications'
import { GroupPickerDialog } from '../features/groups/GroupPickerDialog'
import { LayoutModals, type MemberActionModal } from './app-layout/LayoutModals'
import { MemberPanel } from './app-layout/MemberPanel'
import { PageSkeleton } from '../components/PageSkeleton'
import type { SpaceAction } from './app-layout/SpaceMenu'
import { SpaceMenuContext, type SpaceMenu } from '../features/users/userMenuContext'
import { ActiveCallCard } from './app-layout/ActiveCallCard'
import { MobileCallStrip } from '../features/voice/components/MobileCallStrip'
import { CallAudioRenderer } from '../features/voice/components/CallAudioRenderer'
import { AppRail } from './app-layout/AppRail'
import { ChannelBar } from './app-layout/ChannelBar'
import { cn } from '../lib/utils'
import { useIsMobile } from '../hooks/use-mobile'
import { useContainerWidth } from '../hooks/useViewport'
import { paneWidths } from './app-layout/navigation'
import { CompactBack } from '../components/CompactBack'
import { Sheet, SheetContent, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { Card, CardContent } from '@/components/ui/card'
import { toast } from 'sonner'
import type { Channel } from '../types/domain'

const EMPTY_CHANNELS: Channel[] = []
/** Pixels a resize handle moves per arrow-key press. */
const RESIZE_KEYBOARD_STEP = 16

/**
 * Draggable pane divider. A focusable `separator` is an ARIA window splitter,
 * so it carries `aria-value*` and must be operable by keyboard as well as
 * pointer — arrows nudge, Home/End jump to the limits.
 *
 * `direction` is +1 when dragging the handle right widens the pane (it sits on
 * the pane's right edge) and -1 when it narrows it (handle on the left edge),
 * matching the pointer maths in each caller.
 */
function ResizeHandle({
  label,
  width,
  min,
  max,
  direction,
  className,
  onResize,
}: {
  label: string
  width: number
  min: number
  max: number
  direction: 1 | -1
  className: string
  onResize: (width: number) => void
}) {
  const cleanup = useRef<(() => void) | null>(null)
  useEffect(() => () => cleanup.current?.(), [])
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuenow={width}
      aria-valuemin={min}
      aria-valuemax={max}
      tabIndex={0}
      className={cn(
        'group focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary',
        className,
      )}
      onPointerDown={(event) => {
        if (event.button !== 0) return
        event.preventDefault()
        cleanup.current?.()
        const target = event.currentTarget
        const pointerId = event.pointerId
        const startX = event.clientX
        const previousCursor = document.body.style.cursor
        const previousSelection = document.body.style.userSelect
        const move = (next: PointerEvent) => {
          if (next.pointerId === pointerId) onResize(width + (next.clientX - startX) * direction)
        }
        const finish = () => {
          cleanup.current = null
          target.removeEventListener('pointermove', move)
          target.removeEventListener('pointerup', finish)
          target.removeEventListener('pointercancel', finish)
          target.removeEventListener('lostpointercapture', finish)
          if (target.hasPointerCapture(pointerId)) target.releasePointerCapture(pointerId)
          document.body.style.cursor = previousCursor
          document.body.style.userSelect = previousSelection
        }
        cleanup.current = finish
        target.setPointerCapture(pointerId)
        target.addEventListener('pointermove', move)
        target.addEventListener('pointerup', finish)
        target.addEventListener('pointercancel', finish)
        target.addEventListener('lostpointercapture', finish)
        document.body.style.cursor = 'col-resize'
        document.body.style.userSelect = 'none'
      }}
      onDoubleClick={() => onResize(min)}
      onKeyDown={(event) => {
        const step =
          event.key === 'ArrowLeft' ? -RESIZE_KEYBOARD_STEP
          : event.key === 'ArrowRight' ? RESIZE_KEYBOARD_STEP
          : 0
        if (step !== 0) {
          event.preventDefault()
          onResize(width + step * direction)
          return
        }
        if (event.key === 'Home') {
          event.preventDefault()
          onResize(min)
        } else if (event.key === 'End') {
          event.preventDefault()
          onResize(max)
        }
      }}
    >
      <div className="pointer-events-none absolute left-1/2 h-full w-0.75 -translate-x-1/2 rounded-full bg-border/60 transition-colors group-hover:bg-primary/55" />
    </div>
  )
}

const CHANNEL_BAR_MIN_WIDTH = 220
const CHANNEL_BAR_MAX_WIDTH = Math.round(CHANNEL_BAR_MIN_WIDTH * 1.7)
const CHANNEL_BAR_WIDTH_STORAGE_KEY = 'letschat.channel-bar-width'

const MEMBER_PANEL_MIN_WIDTH = 240
const MEMBER_PANEL_MAX_WIDTH = Math.round(MEMBER_PANEL_MIN_WIDTH * 1.7)
const MEMBER_PANEL_WIDTH_STORAGE_KEY = 'letschat.member-panel-width'

function clampChannelBarWidth(value: number): number {
  if (!Number.isFinite(value)) return CHANNEL_BAR_MIN_WIDTH
  return Math.min(CHANNEL_BAR_MAX_WIDTH, Math.max(CHANNEL_BAR_MIN_WIDTH, Math.round(value)))
}

function clampMemberPanelWidth(value: number): number {
  if (!Number.isFinite(value)) return MEMBER_PANEL_MIN_WIDTH
  return Math.min(MEMBER_PANEL_MAX_WIDTH, Math.max(MEMBER_PANEL_MIN_WIDTH, Math.round(value)))
}

export function AppLayout() {
  const navigate = useNavigate()
  const location = useLocation()
  const params = useParams()
  const [showCreateServer, setShowCreateServer] = useState(false)
  const [showCreateChannel, setShowCreateChannel] = useState(false)
  const [showInvite, setShowInvite] = useState(false)
  const [showLeaveServer, setShowLeaveServer] = useState(false)
  const [showComposeDm, setShowComposeDm] = useState(false)
  const [memberAction, setMemberAction] = useState<MemberActionModal | null>(null)
  const [channelBarWidth, setChannelBarWidth] = useState<number>(() => {
    if (typeof window === 'undefined') return CHANNEL_BAR_MIN_WIDTH
    const stored = window.localStorage.getItem(CHANNEL_BAR_WIDTH_STORAGE_KEY)
    const parsed = stored ? Number(stored) : CHANNEL_BAR_MIN_WIDTH
    return clampChannelBarWidth(parsed)
  })
  const [memberPanelWidth, setMemberPanelWidth] = useState<number>(() => {
    if (typeof window === 'undefined') return MEMBER_PANEL_MIN_WIDTH
    const stored = window.localStorage.getItem(MEMBER_PANEL_WIDTH_STORAGE_KEY)
    const parsed = stored ? Number(stored) : MEMBER_PANEL_MIN_WIDTH
    return clampMemberPanelWidth(parsed)
  })

  const servers = useServersStore((s) => s.servers)
  const setActiveServerId = useServersStore((s) => s.setActiveServerId)
  const channelsByServer = useChannelsStore((s) => s.channelsByServer)
  const membersByServer = useMembersStore((s) => s.membersByServer)
  const unreadByChannel = useUiStore((s) => s.unreadByChannel)
  const unreadByDmPartner = useUiStore((s) => s.unreadByDmPartner)
  const unreadByGroup = useGroupStore((s) => s.unreadByGroup)
  const mutedChannels = useUiStore((s) => s.mutedChannels)
  const mutedUsers = useUiStore((s) => s.mutedUsers)
  const clearDmUnread = useUiStore((s) => s.clearDmUnread)
  const toggleMutedChannel = useUiStore((s) => s.toggleMutedChannel)
  const toggleMutedUser = useUiStore((s) => s.toggleMutedUser)
  const participantsByChannel = useVoiceStore((s) => s.participantsByChannel)
  const conversations = useDmStore((s) => s.conversations)
  const friends = useFriendsStore((s) => s.friends)
  const usersByIdentity = useUsersStore((s) => s.byIdentity)
  const dmVoiceParticipantsByRoom = useDmVoiceStore((s) => s.participantsByRoom)
  const dmJoinedPartnerIdentity = useDmVoiceSessionStore((s) => s.joinedPartnerIdentity)
  const dmVoiceJoining = useDmVoiceSessionStore((s) => s.joining)
  const dmVoiceRoom = useDmVoiceSessionStore((s) => s.room)
  const joinedVoiceChannelId = useVoiceSessionStore((s) => s.joinedChannelId)
  const voiceRoom = useVoiceSessionStore((s) => s.room)
  const voiceJoining = useVoiceSessionStore((s) => s.joining)
  const connectionStatus = useConnectionStore((s) => s.status)
  const synced = useConnectionStore((s) => s.synced)
  const selfIdentity = useConnectionStore((s) => s.identity)
  const activeServerId = Number(params.serverId ?? 0) || null
  const activeChannelId = Number(params.channelId ?? 0) || null
  const setActiveChannelId = useUiStore((s) => s.setActiveChannelId)
  const setActiveDmPartner = useUiStore((s) => s.setActiveDmPartner)
  const clearUnread = useUiStore((s) => s.clearUnread)
  const rightPanelOpen = useUiStore((s) => s.rightPanelOpen)
  const isMobile = useIsMobile()
  const activeDmIdentity = params.identity && params.identity !== 'friends' ? params.identity : null
  const isSettingsPage = location.pathname.startsWith('/app/settings')
  const isDiscoverPage = location.pathname.startsWith('/app/discover')
  const isServerManagePage = /^\/app\/[^/]+\/manage\/?$/.test(location.pathname)
  // Settings and Discover are full-pane: no channel bar, collapsed two-column grid.
  const pathname = location.pathname.replace(/\/+$/, '')
  const isListPage = pathname === '/app/spaces' || pathname === '/app/messages' || /^\/app\/\d+\/channels\/?$/.test(location.pathname)
  const isFullPanePage = isSettingsPage || isDiscoverPage || isListPage || pathname === '/app/call'
  const { ref: layoutRef, width: layoutWidth } = useContainerWidth()
  const { channelWidth: displayedChannelWidth, membersInline } = paneWidths(layoutWidth, channelBarWidth, memberPanelWidth, isFullPanePage)
  const showMembers = rightPanelOpen && activeServerId !== null && activeChannelId !== null && !isServerManagePage
  const inlineMembers = showMembers && membersInline
  const normalizedSelfIdentity = selfIdentity ? normalizeIdentity(selfIdentity) : null

  useEffect(() => {
    if (activeServerId !== null) {
      setActiveServerId(activeServerId)
    }
  }, [activeServerId, setActiveServerId])

  useEffect(() => {
    setActiveChannelId(activeChannelId)
  }, [activeChannelId, setActiveChannelId])

  useEffect(() => {
    if (activeChannelId !== null) {
      clearUnread(activeChannelId)
    }
  }, [activeChannelId, clearUnread])

  useEffect(() => {
    setActiveDmPartner(activeDmIdentity)
    if (activeDmIdentity) {
      clearDmUnread(activeDmIdentity)
    }
  }, [activeDmIdentity, clearDmUnread, setActiveDmPartner])

  const activeChannels = useMemo(
    () => (activeServerId ? channelsByServer[activeServerId] ?? EMPTY_CHANNELS : EMPTY_CHANNELS),
    [activeServerId, channelsByServer],
  )
  const sidebarChannels = useMemo(
    () =>
      [...activeChannels].sort((left, right) => {
        if (left.section !== right.section) {
          return (left.section ?? '').localeCompare(right.section ?? '', undefined, { sensitivity: 'base' })
        }
        const positionDelta = left.position - right.position
        if (positionDelta !== 0) return positionDelta
        return left.id - right.id
      }),
    [activeChannels],
  )
  const activeServer = servers.find((server) => server.id === activeServerId) ?? null

  // The URL names a space we're no longer in (left it, got kicked, it was
  // deleted, or a stale deep link). Without this the layout renders a ghost
  // "Space" with no channels and no members. Only once the initial sync has
  // landed — before that an absent server just means "not loaded yet".
  useEffect(() => {
    if (!synced || activeServerId === null || activeServer) return
    setActiveServerId(null)
    navigate('/app', { replace: true })
  }, [activeServer, activeServerId, navigate, setActiveServerId, synced])

  const activeServerMembers = useMemo(
    () => (activeServerId ? membersByServer[activeServerId] ?? [] : []),
    [activeServerId, membersByServer],
  )
  const dmFriends = useMemo(() => {
    if (!selfIdentity) return []

    const acceptedFriends = friends.filter((friend) => friend.status === 'Accepted')
    const seen = new Set<string>()
    const contacts: Array<{
      identity: string
      label: string
      username: string
      avatarUrl: string | null
      lastMessagePreview: string
      lastMessageAt: string | null
      lastActivityAt: string | null
      status: UserPresenceStatus
    }> = []

    for (const friend of acceptedFriends) {
      const other =
        normalizeIdentity(friend.userA) === normalizeIdentity(selfIdentity) ? friend.userB
        : normalizeIdentity(friend.userB) === normalizeIdentity(selfIdentity) ? friend.userA
        : null
      if (!other) continue

      const key = normalizeIdentity(other)
      if (seen.has(key)) continue
      seen.add(key)

      const knownUser = Object.values(usersByIdentity).find((user) => normalizeIdentity(user.identity) === key)
      const thread = conversations[other] ?? []
      const lastMessage = thread.length > 0 ? thread[thread.length - 1] : null
      contacts.push({
        identity: other,
        label: knownUser?.displayName || knownUser?.username || other.slice(0, 14),
        username: knownUser?.username || other.slice(0, 12),
        avatarUrl: knownUser?.avatarUrl ?? null,
        lastMessagePreview: lastMessage ? formatDmPreview(lastMessage.content) : 'No messages yet',
        lastMessageAt: lastMessage?.sentAt ?? null,
        lastActivityAt: lastMessage?.sentAt ?? friend.updatedAt,
        status: 'offline',
      })
    }

    contacts.sort((a, b) => {
      const aTime = a.lastActivityAt ? Date.parse(a.lastActivityAt) : 0
      const bTime = b.lastActivityAt ? Date.parse(b.lastActivityAt) : 0
      return bTime - aTime
    })

    return contacts.map((contact) => ({
      identity: contact.identity,
      label: contact.label,
      username: contact.username,
      avatarUrl: contact.avatarUrl,
      lastMessagePreview: contact.lastMessagePreview,
      lastMessageAt: contact.lastMessageAt,
      status: contact.status,
    }))
  }, [conversations, friends, selfIdentity, usersByIdentity])

  const dmContacts = useMemo(
    () => dmFriends.filter((contact) => contact.lastMessageAt !== null),
    [dmFriends],
  )
  const memberProfileByIdentity = useMemo(() => {
    const map = new Map<string, { label: string; avatarUrl: string | null }>()
    for (const member of activeServerMembers) {
      const key = normalizeIdentity(member.userIdentity)
      const label = member.user?.displayName || member.user?.username || member.userIdentity.slice(0, 10)
      map.set(key, { label, avatarUrl: member.user?.avatarUrl ?? null })
    }
    return map
  }, [activeServerMembers])

  const dmCallActiveByIdentity = useMemo(() => {
    const result: Record<string, boolean> = {}
    if (!selfIdentity) return result
    const me = normalizeIdentity(selfIdentity)
    const joinedPartnerKey = dmJoinedPartnerIdentity ? normalizeIdentity(dmJoinedPartnerIdentity) : null
    for (const contact of dmFriends) {
      const other = normalizeIdentity(contact.identity)
      const roomKey = me <= other ? `${me}:${other}` : `${other}:${me}`
      const participants = dmVoiceParticipantsByRoom[roomKey] ?? []
      const selfInRoom = participants.some((participant) => normalizeIdentity(participant.userIdentity) === me)
      result[contact.identity] = selfInRoom || joinedPartnerKey === other
    }
    return result
  }, [dmFriends, dmJoinedPartnerIdentity, dmVoiceParticipantsByRoom, selfIdentity])

  const nowMs = usePresenceStore((s) => s.nowMs)
  const onlineByIdentity = usePresenceStore((s) => s.onlineByIdentity)
  const lastActiveByIdentity = usePresenceStore((s) => s.lastActiveByIdentity)

  const resolveDmPresenceStatus = useCallback((
    identity: string,
    fallbackSeenAtMs: number | null = null,
  ): UserPresenceStatus => {
    const normalizedIdentity = normalizeIdentity(identity)
    const isSelf =
      normalizedSelfIdentity !== null && normalizedSelfIdentity === normalizedIdentity
    const presenceOnline = onlineByIdentity[normalizedIdentity] ?? false
    const presenceActiveAt = lastActiveByIdentity[normalizedIdentity] ?? 0
    const fallbackSeen = fallbackSeenAtMs ?? 0
    const lastActiveAt = Math.max(presenceActiveAt, fallbackSeen)
    const inActiveDmCall = dmCallActiveByIdentity[identity] ?? false
    const connected = isSelf
      ? connectionStatus === 'connected'
      : inActiveDmCall || presenceOnline

    if (!connected) return 'offline'
    const effectiveLastActiveAt = lastActiveAt > 0 ? lastActiveAt : nowMs
    return nowMs - effectiveLastActiveAt > AWAY_AFTER_MS ? 'away' : 'online'
  }, [connectionStatus, dmCallActiveByIdentity, lastActiveByIdentity, normalizedSelfIdentity, nowMs, onlineByIdentity])

  useIncomingDmRing({
    participantsByRoom: dmVoiceParticipantsByRoom,
    usersByIdentity,
    selfIdentity,
    mutedUsers,
    activeDmIdentity,
    joinedDmPartnerIdentity: dmJoinedPartnerIdentity,
    dmJoining: dmVoiceJoining,
    onOpenDm: (identity) => navigate(`/app/dm/${identity}`),
  })

  const dmContactsWithPresence = useMemo(
    () =>
      dmContacts.map((contact) => ({
        ...contact,
        status: resolveDmPresenceStatus(
          contact.identity,
          contact.lastMessageAt ? Date.parse(contact.lastMessageAt) : null,
        ),
      })),
    [dmContacts, resolveDmPresenceStatus],
  )

  const dmFriendsWithPresence = useMemo(
    () =>
      dmFriends.map((friend) => ({
        ...friend,
        status: resolveDmPresenceStatus(
          friend.identity,
          friend.lastMessageAt ? Date.parse(friend.lastMessageAt) : null,
        ),
      })),
    [dmFriends, resolveDmPresenceStatus],
  )

  const quickDmContacts = useMemo(
    () => (dmContactsWithPresence.length > 0 ? dmContactsWithPresence : dmFriendsWithPresence).slice(0, 4),
    [dmContactsWithPresence, dmFriendsWithPresence],
  )

  useEffect(() => {
    const knownChannelIds = new Set<number>()
    for (const channels of Object.values(channelsByServer)) {
      for (const channel of channels) {
        knownChannelIds.add(channel.id)
      }
    }
    for (const [channelIdKey, unread] of Object.entries(unreadByChannel)) {
      if (unread <= 0) continue
      const channelId = Number(channelIdKey)
      if (!Number.isFinite(channelId) || !knownChannelIds.has(channelId)) {
        clearUnread(channelId)
      }
    }

    const knownDmIdentities = new Set<string>()
    for (const contact of dmFriends) {
      knownDmIdentities.add(normalizeIdentity(contact.identity))
    }
    for (const dmIdentity of Object.keys(conversations)) {
      knownDmIdentities.add(normalizeIdentity(dmIdentity))
    }
    for (const [dmIdentity, unread] of Object.entries(unreadByDmPartner)) {
      if (unread <= 0) continue
      if (!knownDmIdentities.has(normalizeIdentity(dmIdentity))) {
        clearDmUnread(dmIdentity)
      }
    }
  }, [channelsByServer, clearDmUnread, clearUnread, conversations, dmFriends, unreadByChannel, unreadByDmPartner])

  const hasUnreadInServer = (serverId: number) =>
    (channelsByServer[serverId] ?? []).some((channel) => (unreadByChannel[channel.id] ?? 0) > 0)

  const countUnreadInServer = (serverId: number) =>
    (channelsByServer[serverId] ?? []).reduce((total, channel) => total + (unreadByChannel[channel.id] ?? 0), 0)

  const countUnreadInDm = () =>
    Object.values(unreadByDmPartner).reduce((total, value) => total + value, 0)
    + Object.values(unreadByGroup).reduce((total, value) => total + value, 0)

  const hasVoiceActivityInServer = (serverId: number): boolean => {
    if (!selfIdentity) return false
    const voiceChannelIds = (channelsByServer[serverId] ?? []).filter((channel) => channel.kind === 'Voice').map((channel) => channel.id)
    if (voiceChannelIds.length === 0) return false

    if (joinedVoiceChannelId !== null && voiceChannelIds.includes(joinedVoiceChannelId)) {
      return true
    }
    return false
  }

  const openChannel = (serverId: number, channelId: number) => {
    setActiveServerId(serverId)
    setActiveChannelId(channelId)
    clearUnread(channelId)
    navigate(`/app/${serverId}/${channelId}`)
  }

  const openServer = (serverId: number) => {
    const channels = channelsByServer[serverId] ?? []
    const preferred = channels.find((channel) => channel.kind !== 'Voice') ?? channels[0]
    if (!preferred) {
      setActiveServerId(serverId)
      navigate(`/app/${serverId}`)
      return
    }
    openChannel(serverId, preferred.id)
  }

  const onSpaceAction = (serverId: number, action: SpaceAction) => {
    if (action === 'read') {
      for (const channel of channelsByServer[serverId] ?? []) {
        if ((unreadByChannel[channel.id] ?? 0) === 0) continue
        clearUnread(channel.id)
        reducers.markChannelRead(channel.id).catch(() => undefined)
      }
    } else if (action === 'manage') {
      navigate(`/app/${serverId}/manage`)
    } else {
      // The invite and leave dialogs act on the open space, so open it first.
      if (serverId !== activeServerId) openServer(serverId)
      if (action === 'invite') setShowInvite(true)
      else setShowLeaveServer(true)
    }
  }


  const onServerLeft = useCallback(() => {
    toast.success('Left space')
    navigate('/app')
  }, [navigate])

  const hasActiveCallDock =
    joinedVoiceChannelId !== null ||
    dmJoinedPartnerIdentity !== null ||
    voiceRoom !== null ||
    dmVoiceRoom !== null ||
    voiceJoining ||
    dmVoiceJoining
  const activeCallDockVisible = hasActiveCallDock && !isMobile && !isFullPanePage
  const {
    activeSpeakerIds: roomActiveSpeakerIds,
    localParticipant: roomLocalParticipant,
    remoteParticipants: roomRemoteParticipants,
  } = useLiveKitRoom(voiceRoom)
  const activeSpeakerIdentityKeys = useMemo(
    () => {
      const activeKeys = Array.from(roomActiveSpeakerIds).map((identity) => normalizeIdentity(identity))
      const result = new Set<string>()

      for (const activeKey of activeKeys) {
        const localMatch =
          roomLocalParticipant && normalizeIdentity(roomLocalParticipant.identity) === activeKey
            ? roomLocalParticipant
            : null
        const participant =
          localMatch ??
          roomRemoteParticipants.find((remoteParticipant) => normalizeIdentity(remoteParticipant.identity) === activeKey)
        const hasMicrophoneTrack = Boolean(
          participant?.getTrackPublication(Track.Source.Microphone)?.audioTrack,
        )
        if (hasMicrophoneTrack) {
          result.add(activeKey)
        }
      }
      return result
    },
    [roomActiveSpeakerIds, roomLocalParticipant, roomRemoteParticipants],
  )

  useEffect(() => {
    void syncUnreadBadgeCount()
  }, [unreadByChannel, unreadByDmPartner])

  useEffect(() => {
    if (typeof window === 'undefined') return
    window.localStorage.setItem(CHANNEL_BAR_WIDTH_STORAGE_KEY, String(channelBarWidth))
  }, [channelBarWidth])

  useEffect(() => {
    if (typeof window === 'undefined') return
    window.localStorage.setItem(MEMBER_PANEL_WIDTH_STORAGE_KEY, String(memberPanelWidth))
  }, [memberPanelWidth])

  const channelBar = (
    <ChannelBar
      channelBarWidth={isListPage ? layoutWidth : displayedChannelWidth}
      activeServerId={activeServerId}
      activeServer={activeServer}
      activeChannelId={activeChannelId}
      channels={sidebarChannels}
      activeChannelsCount={sidebarChannels.length}
      unreadByChannel={unreadByChannel}
      participantsByChannel={participantsByChannel}
      joinedVoiceChannelId={joinedVoiceChannelId}
      activeSpeakerIdentityKeys={activeSpeakerIdentityKeys}
      memberProfileByIdentity={memberProfileByIdentity}
      onOpenCreateChannel={() => setShowCreateChannel(true)}
      onSpaceAction={onSpaceAction}
      isChannelMuted={(channelId) => Boolean(mutedChannels[channelId])}
      onToggleChannelMute={(channelId) => toggleMutedChannel(channelId)}
      onSelectChannel={(channelId) => {
        if (activeServerId === null) return
        openChannel(activeServerId, channelId)
      }}
      onOpenFriends={() => navigate('/app/dm/friends')}
      dmContacts={dmContactsWithPresence}
      dmUnreadByIdentity={unreadByDmPartner}
      isUserMuted={(identity) => Boolean(mutedUsers[normalizeIdentity(identity)])}
      onToggleUserMute={(identity) => toggleMutedUser(normalizeIdentity(identity))}
      activeDmIdentity={activeDmIdentity}
      dmCallActiveByIdentity={dmCallActiveByIdentity}
      onOpenDmContact={(identity) => navigate(`/app/dm/${identity}`)}
      onOpenCompose={() => setShowComposeDm(true)}
    />
  )
  const spaceMenu = useMemo<SpaceMenu | null>(() => activeServerId === null ? null : {
    members: activeServerMembers,
    serverId: activeServerId,
    onKick: (member) => setMemberAction({ kind: 'kick', member }),
    onBan: (member) => setMemberAction({ kind: 'ban', member }),
    onTimeout: (member) => setMemberAction({ kind: 'timeout', member }),
    onRemoveTimeout: (member) => {
      reducers.removeTimeout(activeServerId, member.userIdentity)
        .catch((error: unknown) => toast.error(error instanceof Error ? error.message : 'Could not remove the timeout.'))
    },
    onSetRole: (member, newRole) => setMemberAction({ kind: 'setRole', member, newRole }),
    onTransferOwnership: (member) => setMemberAction({ kind: 'transferOwnership', member }),
  }, [activeServerId, activeServerMembers])
  const memberPanel = (
    <MemberPanel showHeader={inlineMembers} members={activeServerMembers} selfIdentity={selfIdentity} />
  )

  const mainPane = (
    <div
      key="main-pane"
      className={cn('grid min-h-0 min-w-0 gap-2 overflow-hidden', inlineMembers ? 'grid-cols-[minmax(0,1fr)_var(--member-panel-width)]' : 'grid-cols-1')}
      style={{ ['--member-panel-width' as string]: `${memberPanelWidth}px` }}
    >
      <Card className="relative h-full min-h-0 gap-0 border-border/60 bg-card/80 py-0 backdrop-blur">
        <CardContent
          className={cn(
            'h-full min-h-0 overflow-hidden',
            isFullPanePage || isServerManagePage ? 'p-1.5 sm:p-2' : 'p-0',
          )}
        >
          <Suspense fallback={<PageSkeleton />}>
            <Outlet context={{ channelBar, servers, countUnreadInServer, activeCallDockVisible, onCreateSpace: () => setShowCreateServer(true), onCompose: () => setShowComposeDm(true) }} />
          </Suspense>
        </CardContent>
      </Card>

      {inlineMembers ? (
        <div className="relative min-h-0 min-w-0">
          <ResizeHandle
            label="Resize member panel"
            width={memberPanelWidth}
            min={MEMBER_PANEL_MIN_WIDTH}
            max={MEMBER_PANEL_MAX_WIDTH}
            direction={-1}
            className="absolute -left-1.5 top-3 z-20 h-[calc(100%-1.5rem)] w-3 cursor-col-resize max-md:hidden"
            onResize={(next) => setMemberPanelWidth(clampMemberPanelWidth(next))}
          />
          {memberPanel}
        </div>
      ) : null}
    </div>
  )

  return (
    <SpaceMenuContext value={spaceMenu}>
      {/* Persistent call audio sinks — keep audio playing across view navigation. */}
      <CallAudioRenderer />
      <main
        ref={layoutRef}
        className="app-safe-area relative flex h-full min-h-0 flex-col overflow-hidden bg-background p-1 text-foreground"
        style={{ ['--channel-bar-width' as string]: `${displayedChannelWidth}px` }}
      >
        {isMobile && (isSettingsPage || isDiscoverPage || isServerManagePage) ? <div className="shrink-0 border-b"><CompactBack /></div> : null}
        <StorageWarningBanner serverId={activeServerId} />
        <div
          className={cn(
            'grid min-h-0 flex-1 grid-rows-1 gap-1.5 overflow-hidden',
            isMobile ? 'grid-cols-1' : isFullPanePage
              ? 'grid-cols-[48px_minmax(0,1fr)]'
              : 'grid-cols-[48px_var(--channel-bar-width)_minmax(0,1fr)]',
          )}
        >
          {!isMobile ? <AppRail
            servers={servers}
            activeServerId={activeServerId}
            activeDmIdentity={activeDmIdentity}
            quickDmContacts={quickDmContacts}
            onOpenServer={openServer}
            onOpenDmHome={() => navigate('/app/dm/friends')}
            onOpenDmCompose={() => setShowComposeDm(true)}
            onOpenDmContact={(identity) => navigate(`/app/dm/${identity}`)}
            onOpenCreateServer={() => setShowCreateServer(true)}
            onOpenDiscover={() => navigate('/app/discover')}
            onOpenSettings={() => navigate('/app/settings')}
            isDiscoverActive={isDiscoverPage}
            isSettingsActive={isSettingsPage}
            hasUnreadInServer={hasUnreadInServer}
            countUnreadInServer={countUnreadInServer}
            countUnreadInDm={countUnreadInDm}
            dmUnreadByIdentity={unreadByDmPartner}
            hasVoiceActivityInServer={hasVoiceActivityInServer}
            dmCallActiveByIdentity={dmCallActiveByIdentity}
            onSpaceAction={onSpaceAction}
          /> : null}

          {isFullPanePage || isMobile ? null : (
            <div className="grid min-h-0 min-w-0 grid-rows-[minmax(0,1fr)_auto] gap-3">
              <div className="relative min-h-0 min-w-0">
                {channelBar}
                <ResizeHandle
                  label="Resize channel bar"
                  width={channelBarWidth}
                  min={CHANNEL_BAR_MIN_WIDTH}
                  max={CHANNEL_BAR_MAX_WIDTH}
                  direction={1}
                  className="absolute -right-1.5 top-3 z-20 h-[calc(100%-1.5rem)] w-3 cursor-col-resize max-md:hidden"
                  onResize={(next) => setChannelBarWidth(clampChannelBarWidth(next))}
                />
              </div>

              {activeCallDockVisible ? (
                <ActiveCallCard className="max-md:hidden" />
              ) : null}
            </div>
          )}

          {mainPane}
        </div>
        <MobileCallStrip />
      </main>

      <Sheet open={showMembers && !membersInline} onOpenChange={(open) => { if (!open && useUiStore.getState().rightPanelOpen) useUiStore.getState().toggleRightPanel() }}>
        <SheetContent className="data-[side=right]:w-full sm:max-w-sm">
          <SheetHeader><SheetTitle>Members · {activeServerMembers.length}</SheetTitle></SheetHeader>
          <div className="min-h-0 flex-1 px-3 pb-3">{memberPanel}</div>
        </SheetContent>
      </Sheet>

      <LayoutModals
        showCreateServer={showCreateServer}
        showCreateChannel={showCreateChannel}
        showInvite={showInvite}
        showLeaveServer={showLeaveServer}
        memberAction={memberAction}
        activeServerId={activeServerId}
        activeServer={activeServer}
        setShowCreateServer={setShowCreateServer}
        setShowCreateChannel={setShowCreateChannel}
        setShowInvite={setShowInvite}
        setShowLeaveServer={setShowLeaveServer}
        setMemberAction={setMemberAction}
        onServerLeft={onServerLeft}
      />

      <GroupPickerDialog open={showComposeDm} onOpenChange={setShowComposeDm} mode={{ kind: 'create' }} />
    </SpaceMenuContext>
  )
}
