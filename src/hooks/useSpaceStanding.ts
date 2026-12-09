import { useMemo } from 'react'
import { standingFor, type Standing } from '../lib/permissions'
import { useConnectionStore } from '../stores/connectionStore'
import { useMembersStore } from '../stores/membersStore'
import { useSpaceRolesStore } from '../stores/spaceRolesStore'
import type { SpaceRole } from '../types/domain'

const NO_ROLES: SpaceRole[] = []
const NO_IDS: number[] = []

/** `identity`'s standing in the space (yourself by default); null for non-members. */
export function useSpaceStanding(serverId: number | null, identity?: string | null): Standing | null {
  const self = useConnectionStore((s) => s.identity)
  const who = (identity ?? self)?.toLowerCase() ?? null
  const role = useMembersStore((s) => (serverId === null || who === null ? null : s.findRole(serverId, who)))
  const spaceRoles = useSpaceRolesStore((s) => (serverId === null ? NO_ROLES : s.rolesByServer[serverId] ?? NO_ROLES))
  const heldIds = useSpaceRolesStore((s) =>
    serverId === null || who === null ? NO_IDS : s.memberRoleIds[serverId]?.[who] ?? NO_IDS)
  return useMemo(() => {
    if (role === null) return null
    const held = spaceRoles.filter((r) => heldIds.includes(r.id))
    return standingFor(role, held, spaceRoles)
  }, [role, spaceRoles, heldIds])
}
