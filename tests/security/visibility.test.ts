import { describe, it, expect, beforeAll } from 'vitest'
import {
  makeUser,
  createServer,
  createChannel,
  makeFriends,
  makeOpenJoinable,
  uniqueName,
  none,
  some,
  variant,
  type TestUser,
} from './harness'

// Each `my_*` view must return only what the calling identity is entitled to —
// a member's own spaces, a participant's own DMs, etc. The cross-user negative
// assertions (a non-member / third party sees nothing) are the security core.

describe('my_channel_messages: only members of the channel’s space', () => {
  let alice: TestUser
  let bob: TestUser
  const content = `secret-channel-${uniqueName()}`

  beforeAll(async () => {
    alice = await makeUser('alice')
    bob = await makeUser('bob')
    const serverId = await createServer(alice)
    const channelId = await createChannel(alice, serverId)
    await alice.call('send_message', [channelId, content])
  })

  it('the author (a member) sees the message', async () => {
    const { rows } = await alice.sql('SELECT content FROM my_channel_messages')
    expect(rows.some((r) => r.content === content)).toBe(true)
  })

  it('a non-member sees nothing', async () => {
    const { rows } = await bob.sql('SELECT content FROM my_channel_messages')
    expect(rows).toHaveLength(0)
  })
})

describe('my_direct_messages: only the two participants', () => {
  let alice: TestUser
  let bob: TestUser
  let carol: TestUser
  const content = `secret-dm-${uniqueName()}`

  beforeAll(async () => {
    alice = await makeUser('alice')
    bob = await makeUser('bob')
    carol = await makeUser('carol')
    await makeFriends(alice, bob)
    await alice.call('send_direct_message', [bob.idArg, content])
  })

  it('both participants see the DM', async () => {
    const fromAlice = await alice.sql('SELECT content FROM my_direct_messages')
    const fromBob = await bob.sql('SELECT content FROM my_direct_messages')
    expect(fromAlice.rows.some((r) => r.content === content)).toBe(true)
    expect(fromBob.rows.some((r) => r.content === content)).toBe(true)
  })

  it('a third party sees nothing', async () => {
    const { rows } = await carol.sql('SELECT content FROM my_direct_messages')
    expect(rows).toHaveLength(0)
  })
})

describe('my_servers: member spaces ∪ discoverable spaces', () => {
  let alice: TestUser
  let bob: TestUser
  const privateName = uniqueName('priv')
  const discoverableName = uniqueName('disc')

  beforeAll(async () => {
    alice = await makeUser('alice')
    bob = await makeUser('bob')
    await createServer(alice, privateName)
    const discoverableId = await createServer(alice, discoverableName)
    await alice.call('set_server_discovery', [discoverableId, true, none])
  })

  it('the owner sees both of their spaces', async () => {
    const names = (await alice.sql('SELECT name FROM my_servers')).rows.map((r) => r.name)
    expect(names).toEqual(expect.arrayContaining([privateName, discoverableName]))
  })

  it('a non-member sees the discoverable space but not the private one', async () => {
    const names = (await bob.sql('SELECT name FROM my_servers')).rows.map((r) => r.name)
    expect(names).toContain(discoverableName)
    expect(names).not.toContain(privateName)
  })
})

describe('server membership visibility', () => {
  let alice: TestUser
  let bob: TestUser
  let carol: TestUser
  let privateServerId: number
  let discoverableServerId: number

  beforeAll(async () => {
    alice = await makeUser('alice')
    bob = await makeUser('bob')
    carol = await makeUser('carol')
    privateServerId = await createServer(alice) // private: ModeratorsOnly, not discoverable
    discoverableServerId = await createServer(alice)
    await makeOpenJoinable(alice, discoverableServerId)
    await carol.call('join_discoverable_server', [discoverableServerId])
  })

  it('the owner sees their own membership row', async () => {
    const { rows } = await alice.sql('SELECT server_id FROM my_server_members')
    expect(rows.map((r) => Number(r.server_id))).toContain(privateServerId)
  })

  it('a non-member cannot see the membership of a private space', async () => {
    const { rows } = await bob.sql('SELECT server_id FROM my_server_members')
    expect(rows.map((r) => Number(r.server_id))).not.toContain(privateServerId)
  })

  it('a non-member sees only the count for a discoverable space', async () => {
    const members = await bob.sql(
      `SELECT user_identity, role, joined_at, timeout_until FROM my_server_members WHERE server_id = ${discoverableServerId}`,
    )
    expect(members.rows).toHaveLength(0)

    const counts = await bob.sql(
      `SELECT server_id, member_count FROM discover_server_member_counts WHERE server_id = ${discoverableServerId}`,
    )
    expect(counts.rows).toEqual([
      expect.objectContaining({ server_id: discoverableServerId, member_count: 2 }),
    ])
  })
})

describe('my_visible_users: a directory of people you can see, not everyone', () => {
  let alice: TestUser
  let bob: TestUser
  let stranger: TestUser

  beforeAll(async () => {
    alice = await makeUser('alice')
    bob = await makeUser('bob')
    stranger = await makeUser('stranger')
    await makeFriends(alice, bob)
  })

  it('a user sees themselves and their friends', async () => {
    const names = (await alice.sql('SELECT username FROM my_visible_users')).rows.map(
      (r) => r.username,
    )
    expect(names).toEqual(expect.arrayContaining([alice.username, bob.username]))
  })

  it('a user cannot enumerate an unrelated user', async () => {
    const names = (await alice.sql('SELECT username FROM my_visible_users')).rows.map(
      (r) => r.username,
    )
    expect(names).not.toContain(stranger.username)
  })
})

describe('my_bans: visible only to a space’s moderators', () => {
  let owner: TestUser
  let member: TestUser
  let outsider: TestUser
  let serverId: number

  beforeAll(async () => {
    owner = await makeUser('owner')
    member = await makeUser('member')
    outsider = await makeUser('outsider')
    serverId = await createServer(owner)
    await makeOpenJoinable(owner, serverId)
    await member.call('join_discoverable_server', [serverId])
    await owner.call('ban_member', [serverId, member.idArg, some('spam')])
  })

  it('a moderator sees the ban for their space', async () => {
    const { rows } = await owner.sql('SELECT server_id FROM my_bans')
    expect(rows.map((r) => Number(r.server_id))).toContain(serverId)
  })

  it('a non-moderator sees no bans', async () => {
    const { rows } = await outsider.sql('SELECT server_id FROM my_bans')
    expect(rows.map((r) => Number(r.server_id))).not.toContain(serverId)
  })
})

describe('my_space_audit_log: visible only to a space’s moderators', () => {
  let owner: TestUser
  let moderator: TestUser
  let member: TestUser
  let serverId: number

  beforeAll(async () => {
    owner = await makeUser('owner')
    moderator = await makeUser('mod')
    member = await makeUser('member')
    serverId = await createServer(owner)
    await makeOpenJoinable(owner, serverId)
    await moderator.call('join_discoverable_server', [serverId])
    await member.call('join_discoverable_server', [serverId])
    await owner.call('set_member_role', [serverId, moderator.idArg, variant('moderator')])
    await moderator.call('timeout_member', [serverId, member.idArg, 60])
  })

  it('records who did what, and moderators can read it', async () => {
    const { rows } = await moderator.sql(
      `SELECT action, detail FROM my_space_audit_log WHERE server_id = ${serverId}`,
    )
    expect(rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: 'member.timeout' }),
      expect.objectContaining({ action: 'member.role_add' }),
    ]))
  })

  it('a plain member sees nothing', async () => {
    const { rows } = await member.sql(`SELECT action FROM my_space_audit_log WHERE server_id = ${serverId}`)
    expect(rows).toEqual([])
  })

  it('a refused action leaves no entry', async () => {
    await expect(member.call('kick_member', [serverId, moderator.idArg])).rejects.toThrow()
    const { rows } = await owner.sql(
      `SELECT action FROM my_space_audit_log WHERE server_id = ${serverId} AND action = 'member.kick'`,
    )
    expect(rows).toEqual([])
  })
})
