import { randomBytes } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import { createChannel, createServer, makeAdmin, makeFriends, makeUser, ownerSql, type TestUser } from './harness'

const SENTINEL = '__letschat_cleanup_authorized__'

const file = (storageKey: string, fileName: string) =>
  ({ storageKey, fileName, fileSize: 1, mimeType: 'application/octet-stream' })

function content(text: string, attachments: object[]): string {
  const payload = Buffer.from(JSON.stringify({ v: 1, attachments })).toString('base64url')
  return `${text}${text ? '\n\n' : ''}[[LC_ATTACHMENTS_V1:${payload}]]`
}

function payloadOf(message: string): { attachments: Array<{ storageKey: string }>; removed?: Array<{ fileName: string }> } {
  const encoded = message.slice(message.lastIndexOf('[[LC_ATTACHMENTS_V1:') + 20, -2)
  return JSON.parse(Buffer.from(encoded, 'base64url').toString())
}

/** Whether the collector may delete the key now, i.e. nothing references it. */
async function unreferenced(admin: TestUser, storageKey: string): Promise<boolean> {
  const batchId = randomBytes(16).toString('hex')
  await admin.call('claim_unreferenced_storage', [batchId, [storageKey]])
  const result = await admin.sql(`SELECT storage_key FROM storage_deletion_claims_for_cleanup WHERE batch_id = '${batchId}'`)
  const keys = result.rows.map((row) => String(row.storage_key))
  if (!keys.includes(SENTINEL)) throw new Error('cleanup authorization sentinel missing')
  return keys.includes(storageKey)
}

describe('remove_my_attachment', () => {
  let admin: TestUser
  let owner: TestUser
  let member: TestUser
  let channelId: number

  beforeAll(async () => {
    admin = await makeAdmin('rm_admin')
    owner = await makeUser('rm_owner')
    member = await makeUser('rm_member')
    channelId = await createChannel(owner, await createServer(owner))
    await makeFriends(owner, member)
    // A settled module, as in storage-lifecycle.test.ts: claims need a rebuilt index.
    ownerSql('DELETE FROM storage_restore_fence')
    await admin.call('rebuild_storage_references')
  })

  it('takes only the sender\'s file off, keeps the text and the other file, and frees it', async () => {
    const photo = `uploads/ch/${channelId}/${owner.username}/photo.png`
    const notes = `uploads/ch/${channelId}/${owner.username}/notes.pdf`
    await owner.call('send_message', [channelId, content('look', [file(photo, 'photo.png'), file(notes, 'notes.pdf')])])

    await expect(member.call('remove_my_attachment', [photo])).rejects.toThrow(/only the sender/)
    expect(await unreferenced(admin, photo)).toBe(false)

    await owner.call('remove_my_attachment', [photo])
    const { rows } = await owner.sql(`SELECT content, deleted FROM my_channel_messages WHERE channel_id = ${channelId}`)
    expect(rows).toHaveLength(1)
    const message = String(rows[0].content)
    expect(message.startsWith('look\n\n')).toBe(true)
    expect(payloadOf(message)).toMatchObject({ attachments: [{ storageKey: notes }], removed: [{ fileName: 'photo.png' }] })
    expect(await unreferenced(admin, photo)).toBe(true)
    expect(await unreferenced(admin, notes)).toBe(false)
  })

  it('deletes a direct message that was only the file', async () => {
    const clip = `uploads/dm/${owner.username}/${member.username}/clip.mp4`
    await owner.call('send_direct_message', [member.idArg, content('', [file(clip, 'clip.mp4')])])
    await owner.call('remove_my_attachment', [clip])
    const { rows } = await member.sql('SELECT id FROM my_direct_messages')
    expect(rows).toHaveLength(0)
    expect(await unreferenced(admin, clip)).toBe(true)
  })

  it('refuses a profile picture, which is changed in Account settings instead', async () => {
    const avatar = `uploads/avatar/${owner.username}/me.png`
    await owner.call('update_profile', [{ some: owner.username }, { some: avatar }])
    await expect(owner.call('remove_my_attachment', [avatar])).rejects.toThrow(/profile picture or space icon/)
  })
})
