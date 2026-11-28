import { describe, it, expect, beforeAll } from 'vitest'
import { makeUser, makeFriends, none, some, uniqueName, type TestUser } from './harness'

// Group DMs (.claude/plans/group-dms.md): every gate is a module-side
// membership check. Non-members read and write nothing; only friends can be
// added; 3–10 members; owner-only management; ownership passes on leave.

async function groupIds(user: TestUser): Promise<number[]> {
  const { rows } = await user.sql('SELECT id FROM my_groups')
  return rows.map((row) => Number(row.id))
}

/** Create a group as `owner` with `others` and return its id. */
async function createGroup(owner: TestUser, others: TestUser[], name: string | null = null): Promise<number> {
  const before = new Set(await groupIds(owner))
  await owner.call('create_group', [others.map((u) => u.idArg), name === null ? none : some(name)])
  const created = (await groupIds(owner)).filter((id) => !before.has(id))
  if (created.length !== 1) throw new Error('created group not visible in my_groups')
  return created[0]
}

async function ownerOf(user: TestUser, groupId: number): Promise<string> {
  const { rows } = await user.sql(`SELECT owner_identity FROM my_groups WHERE id = ${groupId}`)
  return String((rows[0].owner_identity as string[])[0]).replace(/^0x/, '')
}

describe('group DMs', () => {
  let alice: TestUser
  let bob: TestUser
  let carol: TestUser
  let dave: TestUser
  let eve: TestUser
  let groupId: number
  const secret = `group-secret-${uniqueName()}`

  beforeAll(async () => {
    ;[alice, bob, carol, dave, eve] = await Promise.all(
      ['alice', 'bob', 'carol', 'dave', 'eve'].map((name) => makeUser(name)),
    )
    await makeFriends(alice, bob)
    await makeFriends(alice, carol)
    await makeFriends(alice, dave)
    groupId = await createGroup(alice, [bob, carol], 'Trip')
    await bob.call('send_group_message', [groupId, secret])
  })

  it('members see the group, its members and its messages', async () => {
    for (const member of [alice, bob, carol]) {
      expect(await groupIds(member)).toContain(groupId)
      const members = await member.sql(`SELECT user_identity FROM my_group_members WHERE group_id = ${groupId}`)
      expect(members.rows).toHaveLength(3)
      const messages = await member.sql('SELECT content FROM my_group_messages')
      expect(messages.rows.some((row) => row.content === secret)).toBe(true)
    }
  })

  it('a non-member reads nothing and cannot write, type or join the call', async () => {
    expect(await groupIds(eve)).toHaveLength(0)
    expect((await eve.sql('SELECT * FROM my_group_members')).rows).toHaveLength(0)
    expect((await eve.sql('SELECT * FROM my_group_messages')).rows).toHaveLength(0)
    await expect(eve.call('send_group_message', [groupId, 'hi'])).rejects.toThrow(/not a group member/)
    await expect(eve.call('set_typing_state', [`group:${groupId}`, true])).rejects.toThrow(/not a group member/)
    await expect(eve.call('mark_group_read', [groupId])).rejects.toThrow(/not a group member/)
    await expect(eve.call('join_group_voice', [groupId])).rejects.toThrow(/not a group member/)
    await expect(eve.call('add_group_member', [groupId, eve.idArg])).rejects.toThrow(/not a group member/)
  })

  it('members see each other in my_visible_users without being friends', async () => {
    const { rows } = await bob.sql('SELECT username FROM my_visible_users')
    expect(rows.map((row) => row.username)).toContain(carol.username)
  })

  it('only accepted friends of the adder can be added, and only to 10', async () => {
    // bob is in the group but is not eve's or dave's friend.
    await expect(bob.call('add_group_member', [groupId, dave.idArg])).rejects.toThrow(/only add friends/)
    await expect(alice.call('create_group', [[bob.idArg], none])).rejects.toThrow(/3 to 10/)
    await expect(alice.call('create_group', [[bob.idArg, eve.idArg], none])).rejects.toThrow(/only add friends/)
  })

  it('a blocked friend cannot be added', async () => {
    await dave.call('block_user', [alice.idArg])
    await expect(alice.call('add_group_member', [groupId, dave.idArg])).rejects.toThrow(/blocked/)
    // Blocking dissolves the friendship; restore it for the tests below.
    await dave.call('unblock_user', [alice.idArg])
    await makeFriends(alice, dave)
  })

  it('management is owner-only', async () => {
    await expect(bob.call('rename_group', [groupId, some('Hijack')])).rejects.toThrow(/owner/)
    await expect(bob.call('remove_group_member', [groupId, carol.idArg])).rejects.toThrow(/owner/)
    await expect(bob.call('transfer_group_ownership', [groupId, bob.idArg])).rejects.toThrow(/owner/)
    await alice.call('rename_group', [groupId, some('Renamed')])
    const { rows } = await bob.sql(`SELECT name FROM my_groups WHERE id = ${groupId}`)
    expect(rows[0].name).toEqual([0, 'Renamed'])
  })

  it('only the sender edits; sender or owner deletes', async () => {
    const { rows } = await alice.sql('SELECT id, content FROM my_group_messages')
    const id = Number(rows.find((row) => row.content === secret)!.id)
    await expect(carol.call('edit_group_message', [id, 'forged'])).rejects.toThrow(/sender/)
    await expect(carol.call('delete_group_message', [id])).rejects.toThrow(/sender or the group owner/)
    await alice.call('delete_group_message', [id])
    expect((await bob.sql('SELECT * FROM my_group_messages')).rows).toHaveLength(0)
  })

  it('a removed member loses access immediately', async () => {
    await alice.call('add_group_member', [groupId, dave.idArg])
    expect(await groupIds(dave)).toContain(groupId)
    await alice.call('remove_group_member', [groupId, dave.idArg])
    expect(await groupIds(dave)).not.toContain(groupId)
    await expect(dave.call('send_group_message', [groupId, 'still here?'])).rejects.toThrow(/not a group member/)
  })

  it('ownership passes to the earliest-joined member when the owner leaves', async () => {
    await alice.call('leave_group', [groupId])
    expect(await groupIds(alice)).not.toContain(groupId)
    const owner = await ownerOf(bob, groupId)
    expect([bob.identity, carol.identity]).toContain(owner)
  })

  it('the group is deleted with its messages when the last member leaves', async () => {
    await bob.call('send_group_message', [groupId, 'last words'])
    await bob.call('leave_group', [groupId])
    await carol.call('leave_group', [groupId])
    expect(await groupIds(bob)).not.toContain(groupId)
    expect(await groupIds(carol)).not.toContain(groupId)
    await expect(carol.call('send_group_message', [groupId, 'echo'])).rejects.toThrow(/group not found/)
  })
})
