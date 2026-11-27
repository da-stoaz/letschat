import { expect, it } from 'vitest'
import { authRedirectFor, authReturnPath } from './returnPath'

it('retains invitations and rejects external or unrelated return destinations', () => {
  expect(authReturnPath('?redirect=%2Finvite%2Fabc123')).toBe('/invite/abc123')
  for (const path of ['', 'https://example.com', '//example.com', '/auth', '/invite/a?next=//example.com', '/invite/a\\evil',
    '/app//example.com', '/app/../auth', '/app/1?x=//evil', '/app\\evil', '/applesauce', 'app/1']) {
    expect(authReturnPath(`?redirect=${encodeURIComponent(path)}`)).toBe('/app')
  }
})

it('returns to the in-app page a reload or sign-in started from', () => {
  for (const path of ['/app/group/7', '/app/dm/c200abc', '/app/12/34', '/app/discover', '/app/settings']) {
    expect(authReturnPath(new URL(`http://x${authRedirectFor(path)}`).search)).toBe(path)
  }
  expect(authRedirectFor('/app')).toBe('/auth')
})
