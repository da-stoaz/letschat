import { beforeAll, describe, expect, it } from 'vitest'
import {
  createChannel,
  createServer,
  makeOpenJoinable,
  makeUser,
  none,
  some,
  variant,
  type TestUser,
} from './harness'

// Bits from server/src/permissions.rs.
const MANAGE_SPACE = 1 << 0
const MANAGE_ROLES = 1 << 1
const KICK_MEMBERS = 1 << 3
const BAN_MEMBERS = 1 << 4

async function roleId(user: TestUser, serverId: number, name: string): Promise<number> {
  const { rows } = await user.sql(`SELECT id, name FROM my_space_roles WHERE server_id = ${serverId}`)
  const row = rows.find((r) => r.name === name)
  if (!row) throw new Error(`role "${name}" not visible`)
  return Number(row.id)
}

async function channelNames(user: TestUser, serverId: number): Promise<string[]> {
  const { rows } = await user.sql(`SELECT name FROM my_channels WHERE server_id = ${serverId}`)
  return rows.map((r) => String(r.name))
}

describe('space roles', () => {
  let owner: TestUser
  let moderator: TestUser
  let helper: TestUser
  let member: TestUser
  let victim: TestUser
  let serverId: number
  let helpers: number
  let moderatorRole: number

  beforeAll(async () => {
    owner = await makeUser('roles_owner')
    moderator = await makeUser('roles_mod')
    helper = await makeUser('roles_helper')
    member = await makeUser('roles_member')
    victim = await makeUser('roles_victim')
    serverId = await createServer(owner)
    await makeOpenJoinable(owner, serverId)
    for (const user of [moderator, helper, member, victim]) await user.call('join_discoverable_server', [serverId])

    // The pre-roles reducer still makes a moderator, through the Moderator role.
    await owner.call('set_member_role', [serverId, moderator.idArg, variant('moderator')])
    moderatorRole = await roleId(owner, serverId, 'Moderator')

    await owner.call('create_space_role', [serverId, 'Helpers', some('#22aa88'), KICK_MEMBERS])
    helpers = await roleId(owner, serverId, 'Helpers')
    await owner.call('set_member_space_role', [helper.idArg, helpers, true])
  })

  it('keeps the fixed role in step with the Moderator role', async () => {
    const { rows } = await owner.sql(
      `SELECT role FROM my_server_members WHERE server_id = ${serverId} AND user_identity = 0x${moderator.identity}`,
    )
    expect(JSON.stringify(rows[0].role)).toMatch(/1|moderator/i)
    const held = await member.sql(`SELECT role_id FROM my_space_member_roles WHERE server_id = ${serverId}`)
    expect(held.rows.map((r) => Number(r.role_id))).toEqual(expect.arrayContaining([moderatorRole, helpers]))
  })

  it('grants exactly the permissions a role carries', async () => {
    await expect(helper.call('ban_member', [serverId, victim.idArg, none])).rejects.toThrow(/insufficient permissions/)
    await helper.call('kick_member', [serverId, victim.idArg])
    await victim.call('join_discoverable_server', [serverId])
  })

  it('only acts downwards in the hierarchy', async () => {
    // New roles start at the bottom, below Moderator.
    await expect(helper.call('kick_member', [serverId, moderator.idArg])).rejects.toThrow(/below your highest role/)
    await expect(helper.call('kick_member', [serverId, owner.idArg])).rejects.toThrow(/below your highest role/)
    await expect(moderator.call('kick_member', [serverId, moderator.idArg])).rejects.toThrow(/yourself/)
  })

  it('keeps role management to those allowed, and never above their own rank or permissions', async () => {
    await expect(
      helper.call('create_space_role', [serverId, 'Mine', none, KICK_MEMBERS]),
    ).rejects.toThrow(/insufficient permissions/)
    await expect(helper.call('set_member_space_role', [member.idArg, helpers, true])).rejects.toThrow(
      /insufficient permissions/,
    )

    await owner.call('update_space_role', [moderatorRole, 'Moderator', none, BAN_MEMBERS | KICK_MEMBERS | MANAGE_ROLES])
    // Grants nothing it lacks.
    await expect(
      moderator.call('create_space_role', [serverId, 'Admins', none, MANAGE_SPACE]),
    ).rejects.toThrow(/don't have/)
    // Cannot hand out its own rank.
    await expect(moderator.call('set_member_space_role', [member.idArg, moderatorRole, true])).rejects.toThrow(
      /below your highest role/,
    )
    // Can manage a role below it.
    await moderator.call('set_member_space_role', [member.idArg, helpers, true])
    await moderator.call('set_member_space_role', [member.idArg, helpers, false])
  })

  it('keeps the Moderator role, and refuses unknown permission bits', async () => {
    await expect(owner.call('delete_space_role', [moderatorRole])).rejects.toThrow(/edited but not deleted/)
    await expect(owner.call('create_space_role', [serverId, 'Bad', none, 1 << 20])).rejects.toThrow(/unknown permission/)
    await expect(owner.call('create_space_role', [serverId, 'Bad', some('red'), 0])).rejects.toThrow(/#rrggbb/)
  })

  it('opens a restricted channel only to its roles', async () => {
    const channelId = await createChannel(owner, serverId, 'helpers-only')
    await owner.call('set_channel_access', [channelId, some([helpers])])

    expect(await channelNames(helper, serverId)).toContain('helpers-only')
    expect(await channelNames(member, serverId)).not.toContain('helpers-only')
    await expect(member.call('send_message', [channelId, 'hi'])).rejects.toThrow(/access to this channel/)

    await owner.call('set_channel_access', [channelId, none])
    expect(await channelNames(member, serverId)).toContain('helpers-only')
  })

  it('maps the old moderator-only flag onto the Moderator role', async () => {
    await owner.call('create_channel', [serverId, 'mods-room', variant('text'), none, true])
    const { rows } = await owner.sql(`SELECT role_id FROM my_channel_role_access`)
    expect(rows.map((r) => Number(r.role_id))).toContain(moderatorRole)
    expect(await channelNames(moderator, serverId)).toContain('mods-room')
    expect(await channelNames(helper, serverId)).not.toContain('mods-room')
  })

  it('takes roles away when someone leaves, and only admins migrate', async () => {
    await helper.call('leave_server', [serverId])
    const held = await owner.sql(`SELECT user_identity FROM my_space_member_roles WHERE role_id = ${helpers}`)
    expect(held.rows).toEqual([])
    await expect(owner.call('migrate_space_roles', [])).rejects.toThrow(/instance admin/)
  })
})
