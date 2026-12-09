import type { Role, ServerInvitePolicy, SpaceRole } from '../types/domain'

// Mirrors server/src/permissions.rs. UX only: the reducers enforce the same rules.
export const MANAGE_SPACE = 1 << 0
export const MANAGE_ROLES = 1 << 1
export const MANAGE_CHANNELS = 1 << 2
export const KICK_MEMBERS = 1 << 3
export const BAN_MEMBERS = 1 << 4
export const TIMEOUT_MEMBERS = 1 << 5
export const MANAGE_MESSAGES = 1 << 6
export const MANAGE_INVITES = 1 << 7
export const MANAGE_JOIN_REQUESTS = 1 << 8
export const VIEW_AUDIT_LOG = 1 << 9
export const ALL_PERMISSIONS = (1 << 10) - 1
/** What the fixed Moderator role could do before roles existed. */
export const MODERATOR_DEFAULT = ALL_PERMISSIONS & ~MANAGE_SPACE & ~MANAGE_ROLES

/** Shown in the role editor, top to bottom. */
export const PERMISSIONS: { bit: number; label: string; description?: string }[] = [
  { bit: MANAGE_SPACE, label: 'Manage space', description: 'Name, icon, invite policy, Discover listing and tags.' },
  { bit: MANAGE_ROLES, label: 'Manage roles', description: 'Edit and assign roles below their own highest role.' },
  { bit: MANAGE_CHANNELS, label: 'Manage channels', description: 'Also sees every restricted channel.' },
  { bit: KICK_MEMBERS, label: 'Kick members', description: 'Only members below their highest role.' },
  { bit: BAN_MEMBERS, label: 'Ban members', description: 'Only members below their highest role.' },
  { bit: TIMEOUT_MEMBERS, label: 'Time out members', description: 'Only members below their highest role.' },
  { bit: MANAGE_MESSAGES, label: 'Manage messages', description: "Delete and pin anyone's messages." },
  { bit: MANAGE_INVITES, label: 'Manage invites', description: 'Invite when only moderators may, and revoke invite links.' },
  { bit: MANAGE_JOIN_REQUESTS, label: 'Handle join requests' },
  { bit: VIEW_AUDIT_LOG, label: 'View audit log' },
]

/** A member's standing in one space, as the module computes it. */
export interface Standing {
  isOwner: boolean
  permissions: number
  /** Highest held role position; 0 for none, Infinity for the owner. */
  top: number
  roleIds: number[]
  /** A pre-migration moderator: the fixed Moderator permissions apply. */
  legacyModerator: boolean
}

export function standingFor(role: Role, held: SpaceRole[], spaceRoles: SpaceRole[]): Standing {
  const isOwner = role === 'Owner'
  const standing: Standing = {
    isOwner,
    permissions: isOwner ? ALL_PERMISSIONS : 0,
    top: isOwner ? Infinity : 0,
    roleIds: held.map((r) => r.id),
    legacyModerator: false,
  }
  for (const r of held) {
    standing.permissions |= r.permissions
    standing.top = Math.max(standing.top, r.position)
  }
  // Older servers (no roles at all) and spaces not yet migrated.
  if (role === 'Moderator' && !spaceRoles.some((r) => r.legacyModerator)) {
    standing.permissions |= MODERATOR_DEFAULT
    standing.top = Math.max(standing.top, 1)
    standing.legacyModerator = true
  }
  return standing
}

export const hasPermission = (standing: Standing | null, bit: number): boolean =>
  standing !== null && (standing.isOwner || (standing.permissions & bit) === bit)

/** May `actor` act on `target` (kick, ban, timeout, roles)? */
export const outranks = (actor: Standing, target: Standing): boolean =>
  !target.isOwner && (actor.isOwner || actor.top > target.top)

/** Any permission at all: opens the space settings page. */
export const canOpenSpaceSettings = (standing: Standing | null): boolean =>
  standing !== null && (standing.isOwner || standing.permissions !== 0)

export const canInviteUsers = (standing: Standing | null, invitePolicy: ServerInvitePolicy): boolean =>
  standing !== null && (invitePolicy === 'Everyone' || hasPermission(standing, MANAGE_INVITES))
