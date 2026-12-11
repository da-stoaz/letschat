import { endCallForLostGroup, resetCallSessions } from '../livekit'
import { useComposerStore } from '../../stores/composerStore'
import { readingPositions } from '../../features/chat/readingPosition'
import type { DbConnection } from '../../generated'
import {
  mapUser,
  mapServer,
  mapServerMember,
  mapInvite,
  mapJoinRequest,
  isInviteActive,
  mapDmServerInvite,
  mapChannel,
  mapMessage,
  mapPinnedMessage,
  mapVoiceParticipant,
  mapFriend,
  mapBlock,
  mapDirectMessage,
  mapDmVoiceParticipant,
  mapPresenceState,
  mapTypingState,
  mapReadState,
  mapGroup,
  mapGroupMember,
  mapGroupMessage,
  mapGroupVoiceParticipant,
  mapSpaceAuditEntry,
  mapSpaceRole,
  normalizeIdentity,
  sameIdentity,
  dmReadScopeKey,
} from './mappers'
import { useAuditLogStore } from '../../stores/auditLogStore'
import { SPACE_ROLES_INITIAL, useSpaceRolesStore } from '../../stores/spaceRolesStore'
import { useChannelsStore } from '../../stores/channelsStore'
import { useConnectionStore } from '../../stores/connectionStore'
import { useDiscoverStore } from '../../stores/discoverStore'
import { useJoinRequestStore, type JoinRequestWithUser } from '../../stores/joinRequestStore'
import { useDmStore } from '../../stores/dmStore'
import { GROUP_STORE_INITIAL, useGroupStore } from '../../stores/groupStore'
import { useDmVoiceStore } from '../../stores/dmVoiceStore'
import { isBlockedBy, useFriendsStore } from '../../stores/friendsStore'
import { useMembersStore } from '../../stores/membersStore'
import { useMessagesStore } from '../../stores/messagesStore'
import { usePinsStore } from '../../stores/pinsStore'
import { useSelfStore } from '../../stores/selfStore'
import { useServersStore } from '../../stores/serversStore'
import { useUiStore } from '../../stores/uiStore'
import { useUsersStore } from '../../stores/usersStore'
import { useVoiceStore } from '../../stores/voiceStore'
import { usePresenceStore } from '../../stores/presenceStore'
import { useReadStore } from '../../stores/readStore'
import { useTypingStore } from '../../stores/typingStore'
import { useInvitesStore } from '../../stores/invitesStore'
import { useDmServerInvitesStore } from '../../stores/dmServerInvitesStore'
import type { ServerMemberWithUser } from '../../stores/membersStore'
import type { Channel, DirectMessage, GroupMember, GroupMessage, GroupVoiceParticipant, Identity, JoinRequestStatus, User } from '../../types/domain'

// ─── Helpers ──────────────────────────────────────────────────────────────────

export function joinedServerIds(conn: DbConnection): Set<number> {
  const me = useConnectionStore.getState().identity
  if (!me) return new Set<number>()

  const joined = new Set<number>()
  for (const member of conn.db.my_server_members.iter()) {
    if (sameIdentity(toIdentityString(member.userIdentity), me)) {
      joined.add(toU64Number(member.serverId))
    }
  }
  return joined
}

// Local re-exports so sync functions don't need to call into mappers for these
function toIdentityString(value: unknown): Identity {
  if (value && typeof value === 'object' && 'toHexString' in value) {
    return (value as { toHexString(): string }).toHexString() as Identity
  }
  return String(value) as Identity
}

function toU64Number(value: unknown): number {
  if (typeof value === 'number') return value
  if (typeof value === 'bigint') return Number(value)
  return Number(value)
}

function channelSectionSortValue(section: string | null): string {
  return (section ?? '').trim().toLowerCase()
}

function compareChannelsByLayout(left: Channel, right: Channel): number {
  const sectionDelta = channelSectionSortValue(left.section).localeCompare(channelSectionSortValue(right.section))
  if (sectionDelta !== 0) return sectionDelta

  const positionDelta = left.position - right.position
  if (positionDelta !== 0) return positionDelta

  return left.id - right.id
}

// ─── Unread state ─────────────────────────────────────────────────────────────

export function recomputeUnreadStateFromReadCursors(): void {
  const selfIdentity = useConnectionStore.getState().identity
  if (!selfIdentity) return

  const normalizedSelf = normalizeIdentity(selfIdentity)
  const readRowsByScope = useReadStore.getState().rowsByScope
  const messagesByChannel = useMessagesStore.getState().messagesByChannel
  const conversations = useDmStore.getState().conversations

  const unreadByChannel: Record<number, number> = {}
  for (const [channelIdKey, messages] of Object.entries(messagesByChannel)) {
    const channelId = Number(channelIdKey)
    if (!Number.isFinite(channelId)) continue
    const scopeKey = `channel:${channelId}`
    const lastReadAtMs = Date.parse(readRowsByScope[scopeKey]?.lastReadAt ?? '') || 0
    let unread = 0
    for (const message of messages) {
      if (normalizeIdentity(message.senderIdentity) === normalizedSelf) continue
      const sentAtMs = Date.parse(message.sentAt)
      if (Number.isFinite(sentAtMs) && sentAtMs > lastReadAtMs) unread += 1
    }
    unreadByChannel[channelId] = unread
  }

  const unreadByDmPartner: Record<Identity, number> = {}
  for (const [partnerIdentity, thread] of Object.entries(conversations)) {
    const scopeKey = dmReadScopeKey(selfIdentity, partnerIdentity as Identity)
    const lastReadAtMs = Date.parse(readRowsByScope[scopeKey]?.lastReadAt ?? '') || 0
    let unread = 0
    for (const message of thread) {
      if (normalizeIdentity(message.senderIdentity) === normalizedSelf) continue
      const sentAtMs = Date.parse(message.sentAt)
      if (Number.isFinite(sentAtMs) && sentAtMs > lastReadAtMs) unread += 1
    }
    unreadByDmPartner[normalizeIdentity(partnerIdentity) as Identity] = unread
  }

  const unreadByGroup: Record<number, number> = {}
  const blocked = useFriendsStore.getState().blocked
  for (const [groupIdKey, thread] of Object.entries(useGroupStore.getState().messagesByGroup)) {
    const lastReadAtMs = Date.parse(readRowsByScope[`group:${groupIdKey}`]?.lastReadAt ?? '') || 0
    unreadByGroup[Number(groupIdKey)] = thread.filter((message) =>
      normalizeIdentity(message.senderIdentity) !== normalizedSelf
      && !isBlockedBy(blocked, message.senderIdentity)
      && Date.parse(message.sentAt) > lastReadAtMs,
    ).length
  }
  useGroupStore.getState().setUnread(unreadByGroup)

  useUiStore.setState((state) => {
    const sameChannel = JSON.stringify(state.unreadByChannel) === JSON.stringify(unreadByChannel)
    const sameDm = JSON.stringify(state.unreadByDmPartner) === JSON.stringify(unreadByDmPartner)
    if (sameChannel && sameDm) return state
    return { ...state, unreadByChannel, unreadByDmPartner }
  })
}

// ─── Sync functions ───────────────────────────────────────────────────────────

export function syncUsers(conn: DbConnection): User[] {
  const users = Array.from(conn.db.my_visible_users.iter()).map(mapUser)
  useUsersStore.getState().setUsers(users)
  const selfIdentity = useConnectionStore.getState().identity

  if (selfIdentity) {
    useSelfStore.getState().setUser(users.find((user) => sameIdentity(user.identity, selfIdentity)) ?? null)
  }

  return users
}

export function syncServers(conn: DbConnection): void {
  const allowedServerIds = joinedServerIds(conn)
  const servers = Array.from(conn.db.my_servers.iter())
    .map(mapServer)
    .filter((server) => allowedServerIds.has(server.id))
  useServersStore.getState().setServers(servers)
}

export function syncDiscover(conn: DbConnection): void {
  const joined = joinedServerIds(conn)

  const memberCounts = new Map<number, number>()
  for (const row of conn.db.discover_server_member_counts.iter()) {
    memberCounts.set(toU64Number(row.serverId), toU64Number(row.memberCount))
  }

  const servers = Array.from(conn.db.my_servers.iter())
    .map(mapServer)
    .filter((server) => server.isDiscoverable && !joined.has(server.id))
    .map((server) => ({
      id: server.id,
      name: server.name,
      ownerIdentity: server.ownerIdentity,
      invitePolicy: server.invitePolicy,
      iconUrl: server.iconUrl,
      description: server.description,
      tags: server.tags,
      memberCount: memberCounts.get(server.id) ?? 0,
    }))

  useDiscoverStore.getState().setServers(servers)
}

export function syncJoinRequests(conn: DbConnection, users: User[] = syncUsers(conn)): void {
  const me = useConnectionStore.getState().identity

  const usersByIdentity = new Map(users.map((user) => [normalizeIdentity(user.identity), user]))
  const mine: Record<number, JoinRequestStatus> = {}
  const byServer: Record<number, JoinRequestWithUser[]> = {}
  for (const row of conn.db.my_join_requests.iter()) {
    const request = mapJoinRequest(row)
    if (me && sameIdentity(request.userIdentity, me)) {
      mine[request.serverId] = request.declined ? 'declined' : 'pending'
    }
    // The view shows someone else's request only to those who may handle it
    // (owner, or a role with the join-requests permission); they act on
    // still-pending ones, declined ones are resolved.
    else if (me && !request.declined) {
      ;(byServer[request.serverId] ??= []).push({
        ...request,
        user: usersByIdentity.get(normalizeIdentity(request.userIdentity)) ?? null,
      })
    }
  }
  for (const rows of Object.values(byServer)) {
    rows.sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  }

  useJoinRequestStore.getState().setRequests(mine, byServer)
}

export function syncMembers(conn: DbConnection, users: User[] = syncUsers(conn)): void {
  const allowedServerIds = joinedServerIds(conn)
  const usersByIdentity = new Map(users.map((user) => [user.identity, user]))
  const members = Array.from(conn.db.my_server_members.iter())
    .map(mapServerMember)
    .filter((member) => allowedServerIds.has(member.serverId))
  const grouped = new Map<number, ServerMemberWithUser[]>()

  for (const member of members) {
    const byServer = grouped.get(member.serverId) ?? []
    byServer.push({ ...member, user: usersByIdentity.get(member.userIdentity) ?? null })
    grouped.set(member.serverId, byServer)
  }

  const store = useMembersStore.getState()
  const existingServerIds = Object.keys(store.membersByServer).map(Number)
  for (const serverId of existingServerIds) {
    if (!grouped.has(serverId)) {
      store.setServerMembers(serverId, [])
    }
  }

  for (const [serverId, rows] of grouped.entries()) {
    store.setServerMembers(serverId, rows)
  }
}

export function syncChannels(conn: DbConnection): void {
  const allowedServerIds = joinedServerIds(conn)
  const channels = Array.from(conn.db.my_channels.iter())
    .map(mapChannel)
    .filter((channel) => allowedServerIds.has(channel.serverId))
  const grouped = new Map<number, Channel[]>()
  for (const channel of channels) {
    const byServer = grouped.get(channel.serverId) ?? []
    byServer.push(channel)
    grouped.set(channel.serverId, byServer)
  }

  const store = useChannelsStore.getState()
  const existingServerIds = Object.keys(store.channelsByServer).map(Number)
  for (const serverId of existingServerIds) {
    if (!grouped.has(serverId)) {
      store.setServerChannels(serverId, [])
    }
  }

  for (const [serverId, rows] of grouped.entries()) {
    rows.sort(compareChannelsByLayout)
    store.setServerChannels(serverId, rows)
  }
}

export function syncMessages(conn: DbConnection): void {
  const messages = Array.from(conn.db.my_channel_messages.iter()).map(mapMessage)
  const grouped = new Map<number, typeof messages>()
  for (const message of messages) {
    const byChannel = grouped.get(message.channelId) ?? []
    byChannel.push(message)
    grouped.set(message.channelId, byChannel)
  }

  const store = useMessagesStore.getState()
  // A channel whose last message was hard-deleted (or that was deleted
  // outright) drops out of the view entirely; without this its old rows
  // stayed in the store (BUG_ANALYSIS D6).
  for (const channelId of Object.keys(store.messagesByChannel).map(Number)) {
    if (!grouped.has(channelId)) store.setChannelMessages(channelId, [])
  }
  for (const [channelId, rows] of grouped.entries()) {
    store.setChannelMessages(channelId, rows)
  }
}

export function syncPins(conn: DbConnection): void {
  const pins = Array.from(conn.db.my_pinned_messages.iter()).map(mapPinnedMessage)
  const grouped = new Map<number, typeof pins>()
  for (const pin of pins) {
    const byChannel = grouped.get(pin.channelId) ?? []
    byChannel.push(pin)
    grouped.set(pin.channelId, byChannel)
  }

  const store = usePinsStore.getState()
  const existingChannelIds = Object.keys(store.pinsByChannel).map(Number)
  for (const channelId of existingChannelIds) {
    if (!grouped.has(channelId)) {
      store.setChannelPins(channelId, [])
    }
  }

  for (const [channelId, rows] of grouped.entries()) {
    // Newest pins first.
    rows.sort((a, b) => b.pinnedAt.localeCompare(a.pinnedAt))
    store.setChannelPins(channelId, rows)
  }
}

export function syncVoiceParticipants(conn: DbConnection): void {
  const participants = Array.from(conn.db.my_voice_participants.iter()).map(mapVoiceParticipant)
  const grouped = new Map<number, typeof participants>()
  for (const participant of participants) {
    const byChannel = grouped.get(participant.channelId) ?? []
    byChannel.push(participant)
    grouped.set(participant.channelId, byChannel)
  }

  const store = useVoiceStore.getState()
  const existingChannelIds = Object.keys(store.participantsByChannel).map(Number)
  for (const channelId of existingChannelIds) {
    if (!grouped.has(channelId)) {
      store.setParticipants(channelId, [])
    }
  }

  for (const [channelId, rows] of grouped.entries()) {
    store.setParticipants(channelId, rows)
  }
}

export function syncFriends(conn: DbConnection): void {
  const me = useConnectionStore.getState().identity
  if (!me) {
    useFriendsStore.getState().setFriends([])
    useFriendsStore.getState().setBlocked([])
    return
  }

  const friends = Array.from(conn.db.my_friends.iter()).map(mapFriend)
  const blocked = Array.from(conn.db.my_blocks.iter()).map(mapBlock)

  useFriendsStore.getState().setFriends(friends)
  useFriendsStore.getState().setBlocked(blocked)
}

export function syncDirectMessages(conn: DbConnection): void {
  const directMessages = Array.from(conn.db.my_direct_messages.iter()).map(mapDirectMessage)
  const me = useConnectionStore.getState().identity
  if (!me) return

  const grouped = new Map<Identity, DirectMessage[]>()
  for (const message of directMessages) {
    const partner = message.senderIdentity === me ? message.recipientIdentity : message.senderIdentity
    const thread = grouped.get(partner) ?? []
    thread.push(message)
    grouped.set(partner, thread)
  }

  const store = useDmStore.getState()
  // Same as syncMessages: a thread whose messages both sides deleted is gone
  // from the view and must not keep its old rows (BUG_ANALYSIS D6).
  for (const partner of Object.keys(store.conversations)) {
    if (!grouped.has(partner)) store.setConversation(partner, [])
  }
  for (const [partner, rows] of grouped.entries()) {
    store.setConversation(partner, rows)
  }
}

export function syncDmVoiceParticipants(conn: DbConnection): void {
  const participants = Array.from(conn.db.my_dm_voice_participants.iter()).map(mapDmVoiceParticipant)
  const grouped = new Map<string, typeof participants>()
  for (const participant of participants) {
    const byRoom = grouped.get(participant.roomKey) ?? []
    byRoom.push(participant)
    grouped.set(participant.roomKey, byRoom)
  }

  const store = useDmVoiceStore.getState()
  const existingRoomKeys = Object.keys(store.participantsByRoom)
  for (const roomKey of existingRoomKeys) {
    if (!grouped.has(roomKey)) {
      store.setRoomParticipants(roomKey, [])
    }
  }

  for (const [roomKey, rows] of grouped.entries()) {
    store.setRoomParticipants(roomKey, rows)
  }
}

function groupBy<T>(rows: T[], key: (row: T) => number): Record<number, T[]> {
  const grouped: Record<number, T[]> = {}
  for (const row of rows) (grouped[key(row)] ??= []).push(row)
  return grouped
}

export function syncGroups(conn: DbConnection): void {
  const groups = Array.from(conn.db.my_groups.iter()).map(mapGroup)
  const members = groupBy<GroupMember>(Array.from(conn.db.my_group_members.iter()).map(mapGroupMember), (m) => m.groupId)
  for (const rows of Object.values(members)) rows.sort((a, b) => a.joinedAt.localeCompare(b.joinedAt))
  useGroupStore.getState().setGroups(groups, members)
}

export function syncGroupMessages(conn: DbConnection): void {
  const rows = Array.from(conn.db.my_group_messages.iter()).map(mapGroupMessage)
  useGroupStore.getState().setMessages(groupBy<GroupMessage>(rows, (m) => m.groupId))
}

export function syncGroupVoice(conn: DbConnection): void {
  const rows = Array.from(conn.db.my_group_voice_participants.iter()).map(mapGroupVoiceParticipant)
  useGroupStore.getState().setVoice(groupBy<GroupVoiceParticipant>(rows, (p) => p.groupId))
}

/** The optional group subscription applied; see `connection.ts`. */
export function syncAuditLog(conn: DbConnection): void {
  const byServer: Record<number, ReturnType<typeof mapSpaceAuditEntry>[]> = {}
  for (const row of conn.db.my_space_audit_log.iter()) {
    const entry = mapSpaceAuditEntry(row)
    ;(byServer[entry.serverId] ??= []).push(entry)
  }
  for (const entries of Object.values(byServer)) entries.sort((a, b) => b.id - a.id)
  useAuditLogStore.getState().setEntries(byServer)
}

/** Roles, who holds them and which open restricted channels; optional like the audit log. */
export function syncSpaceRoles(conn: DbConnection): void {
  const rolesByServer: Record<number, ReturnType<typeof mapSpaceRole>[]> = {}
  for (const row of conn.db.my_space_roles.iter()) {
    const role = mapSpaceRole(row)
    ;(rolesByServer[role.serverId] ??= []).push(role)
  }
  for (const roles of Object.values(rolesByServer)) roles.sort((a, b) => b.position - a.position)
  const memberRoleIds: Record<number, Record<string, number[]>> = {}
  for (const row of conn.db.my_space_member_roles.iter()) {
    const byMember = (memberRoleIds[toU64Number(row.serverId)] ??= {})
    ;(byMember[normalizeIdentity(toIdentityString(row.userIdentity))] ??= []).push(toU64Number(row.roleId))
  }
  const channelAccess: Record<number, number[]> = {}
  for (const row of conn.db.my_channel_role_access.iter()) {
    ;(channelAccess[toU64Number(row.channelId)] ??= []).push(toU64Number(row.roleId))
  }
  useSpaceRolesStore.setState({ rolesByServer, memberRoleIds, channelAccess })
}

export function syncGroupState(conn: DbConnection): void {
  syncGroups(conn)
  syncGroupMessages(conn)
  syncGroupVoice(conn)
  // Last: views treat "supported" as "loaded" and must not see it before the rows.
  useGroupStore.getState().setSupported(true)
  endCallForLostGroup()
  recomputeUnreadStateFromReadCursors()
}

export function syncPresenceStates(conn: DbConnection): void {
  const rows = Array.from(conn.db.my_presence_states.iter()).map(mapPresenceState)
  usePresenceStore.getState().setPresenceRows(rows)
}

export function syncTypingStates(conn: DbConnection): void {
  const rows = Array.from(conn.db.my_typing_states.iter()).map(mapTypingState)
  useTypingStore.getState().setTypingRows(rows)
}

export function syncReadStates(conn: DbConnection): void {
  const rows = Array.from(conn.db.my_read_states.iter()).map(mapReadState)
  useReadStore.getState().setReadRows(rows)
}

export function syncInvites(conn: DbConnection): void {
  const allowedServerIds = joinedServerIds(conn)
  const inviteRows = Array.from(conn.db.my_invites.iter())
    .map(mapInvite)
    .filter((inv) => allowedServerIds.has(inv.serverId))
    .filter(isInviteActive)

  const store = useInvitesStore.getState()
  const grouped = new Map<number, typeof inviteRows>()
  for (const inv of inviteRows) {
    const byServer = grouped.get(inv.serverId) ?? []
    byServer.push(inv)
    grouped.set(inv.serverId, byServer)
  }
  for (const [serverId, rows] of grouped.entries()) {
    store.setServerInvites(serverId, rows)
  }

  const knownServerIds = new Set<number>([
    ...Object.keys(store.invitesByServer).map((key) => Number(key)),
    ...Array.from(allowedServerIds),
  ])

  for (const serverId of knownServerIds) {
    if (!grouped.has(serverId)) {
      store.setServerInvites(serverId, [])
    }
  }
}

export function syncDmServerInvites(conn: DbConnection): void {
  const rows = Array.from(conn.db.my_dm_server_invites.iter()).map(mapDmServerInvite)
  useDmServerInvitesStore.getState().setInvites(rows)
}

export function syncServerScopedState(conn: DbConnection, users: User[] = syncUsers(conn)): void {
  syncServers(conn)
  syncMembers(conn, users)
  syncChannels(conn)
  syncInvites(conn)
  syncDiscover(conn)
  syncJoinRequests(conn, users)
}

export function syncAll(conn: DbConnection): void {
  const users = syncUsers(conn)
  syncServerScopedState(conn, users)
  syncMessages(conn)
  syncPins(conn)
  syncVoiceParticipants(conn)
  syncFriends(conn)
  syncDirectMessages(conn)
  syncDmVoiceParticipants(conn)
  // Group tables are deliberately absent: they belong to the separate group
  // subscription (`syncGroupState`). On a reconnect this runs before that one
  // applies, and syncing here would empty every group for a moment and send an
  // open group view away.
  syncPresenceStates(conn)
  syncTypingStates(conn)
  syncReadStates(conn)
  syncDmServerInvites(conn)
  recomputeUnreadStateFromReadCursors()
}

// ─── Client state reset ───────────────────────────────────────────────────────

export function resetClientState(): void {
  useComposerStore.getState().reset()
  readingPositions.clear()
  resetCallSessions()

  useConnectionStore.getState().setIdentity(null)
  useConnectionStore.getState().setSynced(false)
  useSelfStore.getState().setUser(null)
  useUsersStore.setState({ users: [], byIdentity: {} })

  useServersStore.setState({ servers: [], activeServerId: null })
  useDiscoverStore.setState({ servers: [] })
  useJoinRequestStore.setState({ myStatusByServer: {}, requestsByServer: {} })
  useChannelsStore.setState({ channelsByServer: {} })
  useMembersStore.setState({ membersByServer: {} })
  useMessagesStore.setState({ messagesByChannel: {}, olderByChannel: {}, historyExhausted: {} })
  usePinsStore.setState({ pinsByChannel: {} })
  useVoiceStore.setState({ participantsByChannel: {}, activeChannelId: null, localTracks: [] })
  useFriendsStore.setState({ friends: [], blocked: [] })
  useDmStore.setState({ conversations: {}, olderByConversation: {}, historyExhausted: {} })
  useDmVoiceStore.setState({ participantsByRoom: {} })
  useGroupStore.setState(GROUP_STORE_INITIAL)
  useAuditLogStore.setState({ supported: false, entriesByServer: {} })
  useSpaceRolesStore.setState(SPACE_ROLES_INITIAL)
  useReadStore.getState().reset()
  useTypingStore.getState().reset()
  useInvitesStore.setState({ invitesByServer: {} })
  useDmServerInvitesStore.setState({ invites: [] })
  useUiStore.setState({
    activeChannelId: null,
    activeDmPartner: null,
    rightPanelOpen: false,
    modals: {},
    unreadByChannel: {},
    unreadByDmPartner: {},
    mutedChannels: {},
    mutedServers: {},
    mutedUsers: {},
  })
  usePresenceStore.getState().reset()
}
