export type u64 = number
export type Identity = string

export type Role = 'Member' | 'Moderator' | 'Owner'
export type ChannelKind = 'Text' | 'Voice' | 'Announcement'
export type FriendStatus = 'Pending' | 'Accepted'
export type ServerInvitePolicy = 'ModeratorsOnly' | 'Everyone'

export interface User {
  identity: Identity
  username: string
  displayName: string
  avatarUrl: string | null
  createdAt: string
  isAdmin: boolean
}

export interface Server {
  id: u64
  name: string
  ownerIdentity: Identity
  invitePolicy: ServerInvitePolicy
  iconUrl: string | null
  createdAt: string
  isDiscoverable: boolean
  description: string | null
  tags: string[]
}

/** A non-member's request to join a discoverable, invite-only space. */
export interface JoinRequest {
  serverId: u64
  userIdentity: Identity
  createdAt: string
  /** A moderator declined it; the row is kept so the requester sees the outcome. */
  declined: boolean
}

export type JoinRequestStatus = 'pending' | 'declined'

/** A discoverable space as shown on the Discover surface (non-member view). */
export interface DiscoverServer {
  id: u64
  name: string
  ownerIdentity: Identity
  invitePolicy: ServerInvitePolicy
  iconUrl: string | null
  description: string | null
  tags: string[]
  memberCount: number
}

export interface ServerMember {
  serverId: u64
  userIdentity: Identity
  role: Role
  joinedAt: string
  timeoutUntil: string | null
}

/** One change to a space, readable by its moderators and owner. */
/** A named role in one space; see `lib/permissions.ts` for the bits. */
export interface SpaceRole {
  id: u64
  serverId: u64
  name: string
  /** `#rrggbb`, or null for the default text color. */
  color: string | null
  permissions: number
  /** Higher sits above lower; members act only on those below their top role. */
  position: number
  /** The built-in Moderator role: editable, not deletable. */
  legacyModerator: boolean
}

export interface SpaceAuditEntry {
  id: number
  serverId: u64
  actorIdentity: Identity
  /** Stable key such as `member.ban`; see `features/server-manage/auditLog.ts`. */
  action: string
  targetIdentity: Identity | null
  /** The target's username when the entry was written. */
  targetUsername: string | null
  detail: string | null
  createdAt: string
}

export interface Ban {
  serverId: u64
  userIdentity: Identity
  bannedBy: Identity
  reason: string | null
  bannedAt: string
}

export interface Invite {
  token: string
  serverId: u64
  createdBy: Identity
  expiresAt: string
  maxUses: number | null
  useCount: number
  allowedUsernames: string[]
}

export type DmInviteStatus = 'Pending' | 'Accepted' | 'Declined'

export interface DmServerInvite {
  id: u64
  serverId: u64
  inviteToken: string
  senderIdentity: Identity
  recipientIdentity: Identity
  status: DmInviteStatus
  createdAt: string
}

export interface Channel {
  id: u64
  serverId: u64
  name: string
  kind: ChannelKind
  position: number
  section: string | null
  moderatorOnly: boolean
}

export interface Message {
  id: u64
  channelId: u64
  senderIdentity: Identity
  content: string
  sentAt: string
  editedAt: string | null
  deleted: boolean
}

export interface PinnedMessage {
  pinId: u64
  channelId: u64
  messageId: u64
  pinnedBy: Identity
  pinnedAt: string
}

export interface VoiceParticipant {
  channelId: u64
  userIdentity: Identity
  joinedAt: string
  muted: boolean
  deafened: boolean
  sharingScreen: boolean
  sharingCamera: boolean
}

export interface Friend {
  userA: Identity
  userB: Identity
  status: FriendStatus
  requestedBy: Identity
  updatedAt: string
}

export interface Block {
  blocker: Identity
  blocked: Identity
  createdAt: string
}

export interface DirectMessage {
  id: u64
  senderIdentity: Identity
  recipientIdentity: Identity
  content: string
  sentAt: string
  editedAt: string | null
  deletedBySender: boolean
  deletedByRecipient: boolean
}

export interface DmVoiceParticipant {
  roomKey: string
  userIdentity: Identity
  userA: Identity
  userB: Identity
  joinedAt: string
  muted: boolean
  deafened: boolean
  sharingScreen: boolean
  sharingCamera: boolean
}

export interface PresenceState {
  identity: Identity
  online: boolean
  lastInteractionAt: string
  updatedAt: string
}

export interface TypingState {
  typingKey: string
  scopeKey: string
  userIdentity: Identity
  updatedAt: string
}

export interface ReadState {
  readKey: string
  scopeKey: string
  userIdentity: Identity
  lastReadAt: string
  updatedAt: string
}

/** A group DM of 3–10 people (see `.claude/plans/group-dms.md`). */
export interface GroupConversation {
  id: u64
  /** `null` = show the member names instead. */
  name: string | null
  ownerIdentity: Identity
  createdAt: string
}

export interface GroupMember {
  groupId: u64
  userIdentity: Identity
  addedBy: Identity
  joinedAt: string
}

export interface GroupMessage {
  id: u64
  groupId: u64
  senderIdentity: Identity
  content: string
  sentAt: string
  editedAt: string | null
}

export interface GroupVoiceParticipant {
  groupId: u64
  userIdentity: Identity
  joinedAt: string
  muted: boolean
  deafened: boolean
  sharingScreen: boolean
  sharingCamera: boolean
}
