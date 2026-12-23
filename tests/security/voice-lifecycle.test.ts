import { describe, it, expect, afterAll, beforeAll } from 'vitest'
import { Identity } from 'spacetimedb'
import { DbConnection } from '../../src/generated'
import { BASE, DB, createServer, makeFriends, makeOpenJoinable, makeUser, none, ownerSql, type TestUser } from './harness'

// Voice presence is connection-scoped: rows record the SpacetimeDB connection
// that claimed them, and the module's `client_disconnected` lifecycle reducer
// sweeps a dying connection's rows. That server-side sweep is the single
// authority for stale-presence cleanup — the client no longer reconciles
// presence at all (the old client-side reconciler could flap join/leave
// against replicated lag). These tests exercise the real WebSocket lifecycle,
// not HTTP: a one-off HTTP /call connection dies as soon as the call returns,
// so HTTP-created presence is swept immediately — asserted here too, since the
// whole design hangs on that semantics.

const WS_URI = BASE.replace(/^http/, 'ws')

function connect(token: string): Promise<DbConnection> {
  return new Promise((resolve, reject) => {
    const conn = DbConnection.builder()
      .withUri(WS_URI)
      .withDatabaseName(DB)
      .withLightMode(false)
      .withCompression('none')
      .withToken(token)
      .onConnect(() => resolve(conn))
      .onConnectError((_conn, error) => reject(error))
      .build()
    setTimeout(() => reject(new Error('WebSocket connect timeout')), 15_000)
  })
}

async function until(check: () => boolean | Promise<boolean>, timeoutMs = 8000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return true
    await new Promise((r) => setTimeout(r, 250))
  }
  return check()
}

function voiceRowCount(channelId: number): number {
  const out = ownerSql(`SELECT voice_key FROM voice_participant WHERE channel_id = ${channelId}`)
  return out.split('\n').filter((line) => /^\s*"/.test(line)).length
}

describe('voice presence — connection lifecycle', () => {
  let owner: TestUser
  let voiceChannelId: number
  let conn: DbConnection | null = null

  beforeAll(async () => {
    owner = await makeUser('vlc')
    await createServer(owner)
    // create_server seeds a General voice channel; find it via the owner's
    // view. Enums serialise as [variantIndex, []] — ChannelKind::Voice is 1.
    const { rows } = await owner.sql("SELECT id, kind FROM my_channels WHERE name = 'General'")
    const voiceRow = rows.find((r) => Array.isArray(r.kind) && r.kind[0] === 1)
    if (!voiceRow) throw new Error('seeded voice channel not found')
    voiceChannelId = Number(voiceRow.id)
  })

  afterAll(() => {
    conn?.disconnect()
  })

  it('a join over HTTP does not outlive its one-shot connection', async () => {
    await owner.call('join_voice_channel', [voiceChannelId])
    expect(
      await until(() => voiceRowCount(voiceChannelId) === 0, 5000),
      'HTTP-created presence row should be swept when its ephemeral connection dies',
    ).toBe(true)
  })

  it('presence persists while the WebSocket lives and is swept when it dies', async () => {
    conn = await connect(owner.token)
    conn.reducers.joinVoiceChannel({ channelId: BigInt(voiceChannelId) })

    expect(
      await until(() => voiceRowCount(voiceChannelId) === 1),
      'presence row should exist while the connection is alive',
    ).toBe(true)

    // Row must still be there seconds later — nothing reconciles it away.
    await new Promise((r) => setTimeout(r, 2000))
    expect(voiceRowCount(voiceChannelId)).toBe(1)

    conn.disconnect()
    conn = null

    expect(
      await until(() => voiceRowCount(voiceChannelId) === 0),
      'client_disconnected should sweep the dead connection’s presence row',
    ).toBe(true)
  })

  it('disconnect only sweeps rows owned by that connection', async () => {
    const secondServerId = await createServer(owner)
    const { rows } = await owner.sql('SELECT id, server_id, kind FROM my_channels')
    const secondVoice = rows.find(
      (row) =>
        Number(row.server_id) === secondServerId && Array.isArray(row.kind) && row.kind[0] === 1,
    )
    if (!secondVoice) throw new Error('second seeded voice channel not found')
    const secondVoiceChannelId = Number(secondVoice.id)

    const firstConn = await connect(owner.token)
    const secondConn = await connect(owner.token)
    try {
      firstConn.reducers.joinVoiceChannel({ channelId: BigInt(voiceChannelId) })
      secondConn.reducers.joinVoiceChannel({ channelId: BigInt(secondVoiceChannelId) })

      expect(
        await until(
          () =>
            voiceRowCount(voiceChannelId) === 1 &&
            voiceRowCount(secondVoiceChannelId) === 1,
        ),
      ).toBe(true)

      firstConn.disconnect()
      expect(
        await until(
          () =>
            voiceRowCount(voiceChannelId) === 0 &&
            voiceRowCount(secondVoiceChannelId) === 1,
        ),
        'disconnect should leave the same user’s row from another connection alone',
      ).toBe(true)
    } finally {
      firstConn.disconnect()
      secondConn.disconnect()
    }

    expect(await until(() => voiceRowCount(secondVoiceChannelId) === 0)).toBe(true)
  })

  it('can reclaim its slot in a full channel while the pre-reload socket is still open', async () => {
    const serverId = await createServer(owner)
    await makeOpenJoinable(owner, serverId)
    const { rows } = await owner.sql(`SELECT id FROM my_channels WHERE server_id = ${serverId} AND name = 'General'`)
    const channelId = BigInt(Number(rows[0].id))
    const sockets: DbConnection[] = []
    try {
      const old = await connect(owner.token)
      sockets.push(old)
      await old.reducers.joinVoiceChannel({ channelId })
      for (let i = 0; i < 14; i++) {
        const user = await makeUser('full_voice')
        await user.call('join_discoverable_server', [serverId])
        const socket = await connect(user.token)
        sockets.push(socket)
        await socket.reducers.joinVoiceChannel({ channelId })
      }
      expect(voiceRowCount(Number(channelId))).toBe(15)
      const newcomer = await makeUser('full_new')
      await newcomer.call('join_discoverable_server', [serverId])
      await expect(newcomer.call('join_voice_channel', [Number(channelId)])).rejects.toThrow(/full/)
      const resumed = await connect(owner.token)
      sockets.push(resumed)
      await expect(resumed.reducers.joinVoiceChannel({ channelId })).resolves.toBeUndefined()
      old.disconnect()
      expect(voiceRowCount(Number(channelId))).toBe(15)
    } finally {
      for (const socket of sockets) socket.disconnect()
    }
  })

  it.each(['channel', 'dm'] as const)('a stale %s leave cannot delete a newer connection’s participation', async kind => {
    const friend = kind === 'dm' ? await makeUser('vlate') : null
    if (friend) await makeFriends(owner, friend)
    const old = await connect(owner.token)
    const current = await connect(owner.token)
    const join = (socket: DbConnection) => friend
      ? socket.reducers.joinDmVoice({ otherIdentity: Identity.fromString(friend.identity) })
      : socket.reducers.joinVoiceChannel({ channelId: BigInt(voiceChannelId) })
    const leave = (socket: DbConnection) => friend
      ? socket.reducers.leaveDmVoice({ otherIdentity: Identity.fromString(friend.identity) })
      : socket.reducers.leaveVoiceChannel({ channelId: BigInt(voiceChannelId) })
    const query = friend ? 'SELECT user_identity FROM my_dm_voice_participants' : `SELECT user_identity FROM my_voice_participants WHERE channel_id = ${voiceChannelId}`
    try {
      await join(old)
      await join(current)
      await leave(old)
      expect((await owner.sql(query)).rows, 'a delayed leave from another connection must preserve the row used to authorize the new call').toHaveLength(1)
      await leave(current)
      expect((await owner.sql(query)).rows).toHaveLength(0)
    } finally {
      old.disconnect()
      current.disconnect()
    }
  })

  // BUG_ANALYSIS B11: kick removed the target's voice presence, ban did not, so
  // a banned user stayed a visible participant holding a slot.
  it('a ban removes the banned member from voice', async () => {
    const member = await makeUser('vban_m')
    const serverId = Number(
      (await owner.sql(`SELECT server_id FROM my_channels WHERE id = ${voiceChannelId}`)).rows[0].server_id,
    )
    await makeOpenJoinable(owner, serverId)
    await member.call('join_discoverable_server', [serverId])
    const memberConn = await connect(member.token)
    try {
      memberConn.reducers.joinVoiceChannel({ channelId: BigInt(voiceChannelId) })
      expect(await until(() => voiceRowCount(voiceChannelId) === 1)).toBe(true)

      await owner.call('ban_member', [serverId, member.idArg, none])
      expect(voiceRowCount(voiceChannelId)).toBe(0)
    } finally {
      memberConn.disconnect()
    }
  })

  // BUG_ANALYSIS D1/D2: typing rows and "online" only went away through an
  // orderly client action, so a killed app left both behind forever.
  it('a dying connection clears its typing rows and, if it was the last, presence', async () => {
    const typer = await makeUser('vlife_t')
    const serverId = Number(
      (await owner.sql(`SELECT server_id FROM my_channels WHERE id = ${voiceChannelId}`)).rows[0].server_id,
    )
    await makeOpenJoinable(owner, serverId)
    await typer.call('join_discoverable_server', [serverId])
    const textId = Number(
      (await typer.sql("SELECT id FROM my_channels WHERE name = 'general'")).rows[0].id,
    )
    const typingRows = () =>
      ownerSql(`SELECT typing_key FROM typing_state WHERE user_identity = 0x${typer.identity}`)
        .split('\n')
        .filter((line) => /^\s*"/.test(line)).length
    const online = () =>
      /true/.test(ownerSql(`SELECT online FROM presence_state WHERE identity = 0x${typer.identity}`))

    const typerConn = await connect(typer.token)
    typerConn.reducers.touchPresence({})
    typerConn.reducers.setTypingState({ scopeKey: `channel:${textId}`, isTyping: true })
    expect(await until(() => typingRows() === 1 && online())).toBe(true)

    typerConn.disconnect()
    expect(await until(() => typingRows() === 0 && !online())).toBe(true)
  })
})

// Presence has to exist before LiveKit lets anyone in, so others used to see
// people "in the call" who were still connecting, or never got through.
describe('people still connecting to a call', () => {
  const state = { muted: false, deafened: false, sharingScreen: false, sharingCamera: false }

  it.each(['channel', 'dm', 'group'] as const)('%s: only they see themselves until they report being connected', async kind => {
    const [ann, ben, cat] = [await makeUser('vca'), await makeUser('vcb'), await makeUser('vcc')]
    await makeFriends(ann, ben)
    let view = `SELECT user_identity FROM my_dm_voice_participants`
    let join = (c: DbConnection) => c.reducers.joinDmVoice({ otherIdentity: Identity.fromString(ann.identity) })
    let report = (c: DbConnection) => c.reducers.updateDmVoiceState({ otherIdentity: Identity.fromString(ann.identity), ...state })
    if (kind === 'channel') {
      const serverId = await createServer(ann)
      await makeOpenJoinable(ann, serverId)
      await ben.call('join_discoverable_server', [serverId])
      const channelId = BigInt(Number((await ann.sql(`SELECT id FROM my_channels WHERE server_id = ${serverId} AND name = 'General'`)).rows[0].id))
      view = `SELECT user_identity FROM my_voice_participants WHERE channel_id = ${channelId}`
      join = c => c.reducers.joinVoiceChannel({ channelId })
      report = c => c.reducers.updateVoiceState({ channelId, ...state })
    } else if (kind === 'group') {
      await makeFriends(ann, cat)
      await ann.call('create_group', [[ben.idArg, cat.idArg], none])
      const groupId = BigInt(Number((await ann.sql('SELECT id FROM my_groups')).rows[0].id))
      view = `SELECT user_identity FROM my_group_voice_participants WHERE group_id = ${groupId}`
      join = c => c.reducers.joinGroupVoice({ groupId })
      report = c => c.reducers.updateGroupVoiceState({ groupId, ...state })
    }
    const seenBy = async (user: TestUser) => (await user.sql(view)).rows.length
    const conn = await connect(ben.token)
    try {
      await join(conn)
      expect(await seenBy(ben), 'core-api authorizes the call token with this row').toBe(1)
      expect(await seenBy(ann)).toBe(0)
      await report(conn)
      expect(await seenBy(ann)).toBe(1)
      await join(conn) // Joining again means connecting again.
      expect(await seenBy(ann)).toBe(0)
      // Older apps claim presence again after a reconnect without reporting.
      if (kind === 'dm') expect(await until(async () => (await seenBy(ann)) === 1, 30_000)).toBe(true)
    } finally {
      conn.disconnect()
    }
  }, 45_000)
})

describe('group voice presence — connection lifecycle', () => {
  function groupVoiceRows(groupId: number): number {
    const out = ownerSql(`SELECT voice_key FROM group_voice_participant WHERE group_id = ${groupId}`)
    return out.split('\n').filter((line) => /^\s*"/.test(line)).length
  }

  it('lives as long as the member’s WebSocket and is swept when it dies', async () => {
    const [ann, ben, cat] = [await makeUser('gva'), await makeUser('gvb'), await makeUser('gvc')]
    await makeFriends(ann, ben)
    await makeFriends(ann, cat)
    await ann.call('create_group', [[ben.idArg, cat.idArg], none])
    const groupId = Number((await ann.sql('SELECT id FROM my_groups')).rows[0].id)

    const conn = await connect(ben.token)
    try {
      conn.reducers.joinGroupVoice({ groupId: BigInt(groupId) })
      expect(await until(() => groupVoiceRows(groupId) === 1)).toBe(true)
      await conn.reducers.updateGroupVoiceState({ groupId: BigInt(groupId), muted: false, deafened: false, sharingScreen: false, sharingCamera: false })
      const seen = await cat.sql(`SELECT user_identity FROM my_group_voice_participants WHERE group_id = ${groupId}`)
      expect(seen.rows).toHaveLength(1)
    } finally {
      conn.disconnect()
    }
    expect(await until(() => groupVoiceRows(groupId) === 0)).toBe(true)
  })
})
