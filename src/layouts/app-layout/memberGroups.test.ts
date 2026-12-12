import { describe, expect, it } from 'vitest'
import type { SpaceRole } from '../../types/domain'
import type { ServerMemberWithUser } from '../../stores/membersStore'
import { groupMembers, memberColor } from './memberGroups'

const role = (id: number, position: number, color: string | null, legacyModerator = false): SpaceRole =>
  ({ id, serverId: 1, name: `r${id}`, color, permissions: 0, position, legacyModerator })
const member = (name: string, memberRole: ServerMemberWithUser['role'] = 'Member') =>
  ({ serverId: 1, userIdentity: `0x${name.toUpperCase()}`, role: memberRole, joinedAt: '', timeoutUntil: null, user: null }) as ServerMemberWithUser

describe('groupMembers', () => {
  const admin = role(3, 3, '#ff0000')
  const moderator = role(2, 2, null, true)
  const helper = role(1, 1, '#00ff00')
  const roles = [admin, moderator, helper]

  it('puts the owner first, then each member under their top role, then Members', () => {
    const held = { '0xbob': [1, 3], '0xcara': [1], '0xdan': [2] }
    const groups = groupMembers([member('zed'), member('cara'), member('bob'), member('dan', 'Moderator'), member('own', 'Owner')], roles, held)
    expect(groups.map((g) => [g.label, g.members.map((m) => m.userIdentity)])).toEqual([
      ['Owner', ['0xOWN']],
      ['r3', ['0xBOB']],
      ['r2', ['0xDAN']],
      ['r1', ['0xCARA']],
      ['Members', ['0xZED']],
    ])
    expect(groups[1].color).toBe('#ff0000')
  })

  it('keeps the fixed Moderators group on a space without roles', () => {
    const groups = groupMembers([member('dan', 'Moderator'), member('zed')], [], undefined)
    expect(groups.map((g) => g.label)).toEqual(['Moderators', 'Members'])
  })

  it('colors a name with the highest colored role, skipping uncolored ones', () => {
    expect(memberColor(member('dan'), roles, { '0xdan': [2, 1] })).toBe('#00ff00')
    expect(memberColor(member('zed'), roles, undefined)).toBeNull()
  })
})
