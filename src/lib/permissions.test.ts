import { describe, expect, it } from 'vitest'
import type { SpaceRole } from '../types/domain'
import {
  BAN_MEMBERS, canInviteUsers, hasPermission, MANAGE_MESSAGES, MANAGE_ROLES, MANAGE_SPACE, MODERATOR_DEFAULT, outranks, standingFor,
} from './permissions'

const role = (id: number, position: number, permissions: number, legacyModerator = false): SpaceRole =>
  ({ id, serverId: 1, name: `r${id}`, color: null, permissions, position, legacyModerator })

describe('standingFor', () => {
  const moderator = role(1, 2, MODERATOR_DEFAULT, true)
  const helper = role(2, 1, MANAGE_MESSAGES)
  const space = [moderator, helper]

  it('gives the owner everything and the top rank', () => {
    const owner = standingFor('Owner', [], space)
    expect(hasPermission(owner, MANAGE_SPACE | MANAGE_ROLES)).toBe(true)
    expect(outranks(owner, standingFor('Moderator', [moderator], space))).toBe(true)
  })

  it('unions role bits and ranks by the highest role', () => {
    const mod = standingFor('Moderator', [moderator], space)
    const help = standingFor('Member', [helper], space)
    expect(hasPermission(help, MANAGE_MESSAGES)).toBe(true)
    expect(hasPermission(help, BAN_MEMBERS)).toBe(false)
    expect(outranks(mod, help)).toBe(true)
    expect(outranks(help, mod)).toBe(false)
    expect(outranks(mod, standingFor('Moderator', [moderator], space))).toBe(false)
    expect(outranks(mod, standingFor('Owner', [], space))).toBe(false)
  })

  it('falls back to the fixed Moderator role without a Moderator role row', () => {
    const legacy = standingFor('Moderator', [], [])
    expect(legacy.legacyModerator).toBe(true)
    expect(hasPermission(legacy, BAN_MEMBERS)).toBe(true)
    expect(hasPermission(legacy, MANAGE_SPACE)).toBe(false)
    expect(outranks(legacy, standingFor('Member', [], []))).toBe(true)
    // Once migrated, the Member→Moderator mirror alone grants nothing.
    expect(standingFor('Moderator', [], space).permissions).toBe(0)
  })

  it('lets anyone invite under the Everyone policy, only invite managers otherwise', () => {
    const member = standingFor('Member', [], space)
    expect(canInviteUsers(member, 'Everyone')).toBe(true)
    expect(canInviteUsers(member, 'ModeratorsOnly')).toBe(false)
    expect(canInviteUsers(standingFor('Moderator', [moderator], space), 'ModeratorsOnly')).toBe(true)
  })
})
