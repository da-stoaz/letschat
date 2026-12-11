import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DbConnection } from '../../src/generated'
import { BASE, DB, createChannel, createServer, makeUser, type TestUser } from './harness'

// Budgets from server/src/limits.rs.
const MESSAGE_BURST = 20

function connect(token: string): Promise<DbConnection> {
  return new Promise((resolve, reject) => {
    const conn = DbConnection.builder()
      .withUri(BASE.replace(/^http/, 'ws'))
      .withDatabaseName(DB)
      .withCompression('none')
      .withToken(token)
      .onConnect(() => resolve(conn))
      .onConnectError((_conn, error) => reject(error))
      .build()
    setTimeout(() => reject(new Error('WebSocket connect timeout')), 15_000)
  })
}

describe('rate limits', () => {
  let sender: TestUser
  let other: TestUser
  let channelId: number
  let conn: DbConnection | undefined

  beforeAll(async () => {
    sender = await makeUser('rl_sender')
    other = await makeUser('rl_other')
    const serverId = await createServer(sender)
    channelId = await createChannel(sender, serverId)
  })

  afterAll(() => conn?.disconnect())

  it('refuses a message flood past the burst, per account', async () => {
    for (let i = 0; i < MESSAGE_BURST; i++) await sender.call('send_message', [channelId, `msg ${i}`])
    await expect(sender.call('send_message', [channelId, 'one too many'])).rejects.toThrow(/too often/)
    // Edits share the budget.
    const { rows } = await sender.sql(`SELECT id FROM my_channel_messages WHERE channel_id = ${channelId}`)
    await expect(sender.call('edit_message', [Number(rows[0].id), 'edited'])).rejects.toThrow(/too often/)
    // The refused calls stored nothing.
    const after = await sender.sql(`SELECT id FROM my_channel_messages WHERE channel_id = ${channelId}`)
    expect(after.rows).toHaveLength(MESSAGE_BURST)
    // Another account has its own budget.
    await expect(other.call('send_friend_request', [sender.idArg])).resolves.toBeUndefined()
  })

  it('reaches the app as a readable error over the WebSocket', async () => {
    conn = await connect(sender.token)
    // The composer shows `error.message` as is.
    await expect(conn.reducers.sendMessage({ channelId: BigInt(channelId), content: 'still flooding' }))
      .rejects.toThrow(/^You're doing that too often\. Try again in \d+ s\.$/)
  })
})
