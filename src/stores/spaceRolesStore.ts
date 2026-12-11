import { create } from 'zustand'
import type { SpaceRole } from '../types/domain'

interface SpaceRolesState {
  /** False until the module answers the roles subscription; older servers never do. */
  supported: boolean
  /** Per space, highest position first. */
  rolesByServer: Record<number, SpaceRole[]>
  /** Per space, per lower-cased identity: the role ids held. */
  memberRoleIds: Record<number, Record<string, number[]>>
  /** Restricted channel id → roles allowed in. */
  channelAccess: Record<number, number[]>
  setSupported: (supported: boolean) => void
}

export const SPACE_ROLES_INITIAL = {
  supported: false,
  rolesByServer: {},
  memberRoleIds: {},
  channelAccess: {},
}

export const useSpaceRolesStore = create<SpaceRolesState>((set) => ({
  ...SPACE_ROLES_INITIAL,
  setSupported: (supported) => set({ supported }),
}))
