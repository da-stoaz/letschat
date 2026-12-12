import type { SpaceRole } from '../../types/domain'
import type { ServerMemberWithUser } from '../../stores/membersStore'

export interface MemberGroup {
  key: string
  label: string
  /** The group role's color, or null for the default text color. */
  color: string | null
  members: ServerMemberWithUser[]
}

const nameOf = (m: ServerMemberWithUser) => m.user?.displayName || m.user?.username || m.userIdentity

/**
 * Owner first, then one group per role (highest first) holding the members whose top role
 * it is, then Members. `roles` is sorted highest position first, as the roles store keeps it.
 */
export function groupMembers(
  members: ServerMemberWithUser[],
  roles: SpaceRole[],
  heldByMember: Record<string, number[]> | undefined,
): MemberGroup[] {
  // A pre-roles server, or a space not migrated yet, still has the fixed Moderator role.
  const legacyModerators = !roles.some((r) => r.legacyModerator)
  const owner: MemberGroup = { key: 'owner', label: 'Owner', color: null, members: [] }
  const byRole = new Map(roles.map((r) => [r.id, { key: `role:${r.id}`, label: r.name, color: r.color, members: [] as ServerMemberWithUser[] }]))
  const moderators: MemberGroup = { key: 'moderators', label: 'Moderators', color: null, members: [] }
  const rest: MemberGroup = { key: 'members', label: 'Members', color: null, members: [] }

  for (const member of members) {
    const held = heldByMember?.[member.userIdentity.toLowerCase()]
    const top = held ? roles.find((r) => held.includes(r.id)) : undefined
    if (member.role === 'Owner') owner.members.push(member)
    else if (top) byRole.get(top.id)!.members.push(member)
    else if (member.role === 'Moderator' && legacyModerators) moderators.members.push(member)
    else rest.members.push(member)
  }

  const groups = [owner, ...byRole.values(), moderators, rest].filter((g) => g.members.length > 0)
  for (const group of groups) group.members.sort((a, b) => nameOf(a).localeCompare(nameOf(b)))
  return groups
}

/** The color of the member's highest colored role, for their name. */
export function memberColor(
  member: ServerMemberWithUser,
  roles: SpaceRole[],
  heldByMember: Record<string, number[]> | undefined,
): string | null {
  const held = heldByMember?.[member.userIdentity.toLowerCase()]
  return (held && roles.find((r) => r.color && held.includes(r.id))?.color) || null
}
