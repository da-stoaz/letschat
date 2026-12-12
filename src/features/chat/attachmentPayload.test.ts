import { expect, it } from 'vitest'
import { parseMessageAttachments } from './attachmentPayload'

const marker = (payload: object) =>
  `[[LC_ATTACHMENTS_V1:${btoa(JSON.stringify(payload)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')}]]`

it('lists files the sender removed, as the module writes them', () => {
  const content = `see below\n\n${marker({
    v: 1,
    attachments: [{ storageKey: 'uploads/ch/1/a/b.pdf', fileName: 'b.pdf', fileSize: 2, mimeType: 'application/pdf' }],
    removed: [{ fileName: 'a.png' }],
  })}`
  expect(parseMessageAttachments(content)).toMatchObject({
    text: 'see below',
    attachments: [{ fileName: 'b.pdf' }],
    removed: ['a.png'],
  })
  expect(parseMessageAttachments('plain').removed).toEqual([])
})
