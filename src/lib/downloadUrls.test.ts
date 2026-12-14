import { expect, it, vi } from 'vitest'
import { authServiceDownloadUrls } from './authService'
import { getSignedDownloadUrls } from './downloadUrls'

vi.mock('./authService', () => ({ authServiceDownloadUrls: vi.fn(), authServiceDownloadUrl: vi.fn() }))
vi.mock('./uploadSession', () => ({ withSessionTokenRetry: (fn: (token: object) => unknown) => fn({}) }))

it('splits more keys than core-api signs at once into several batches', async () => {
  vi.mocked(authServiceDownloadUrls).mockImplementation(async ({ storageKeys }) => {
    if (storageKeys.length > 128) throw new Error('Request failed (400)')
    return { items: storageKeys.map((storageKey) => ({ storageKey, url: `https://s/${storageKey}`, expiresIn: 3600 })) }
  })
  const keys = Array.from({ length: 300 }, (_, i) => `uploads/avatar/me/${i}.png`)

  const urls = await getSignedDownloadUrls(keys)

  expect(urls.size).toBe(300)
  expect(vi.mocked(authServiceDownloadUrls).mock.calls.map(([payload]) => payload.storageKeys.length)).toEqual([128, 128, 44])
})
