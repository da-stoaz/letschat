import { createContext, type ReactNode } from 'react'
import type { ServerMemberWithUser } from '../../stores/membersStore'
import type { Role } from '../../types/domain'

/**
 * The open space, so a user menu anywhere inside it (member panel, chat
 * author, voice) shows the same role, join date and moderator actions.
 * Null outside a space (DMs, groups).
 */
export interface SpaceMenu {
  members: ServerMemberWithUser[]
  selfRole: Role | null
  onKick: (member: ServerMemberWithUser) => void
  onBan: (member: ServerMemberWithUser) => void
  onTimeout: (member: ServerMemberWithUser) => void
  onRemoveTimeout: (member: ServerMemberWithUser) => void
  onSetRole: (member: ServerMemberWithUser, role: 'Member' | 'Moderator') => void
  onTransferOwnership: (member: ServerMemberWithUser) => void
}

export const SpaceMenuContext = createContext<SpaceMenu | null>(null)

export function isTimedOut(member: { timeoutUntil: string | null }): boolean {
  return member.timeoutUntil !== null && new Date(member.timeoutUntil).getTime() > Date.now()
}

/**
 * Extra menu items for a person, from whatever scope the menu opens in (e.g. a
 * group's owner actions), so every card inside that scope shows the same ones.
 * Returns null when there is nothing to add for `identity`.
 */
export const UserMenuExtrasContext = createContext<((identity: string) => ReactNode) | null>(null)
