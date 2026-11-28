import { expect, it, vi } from 'vitest'

vi.mock('../livekit', () => ({ resetCallSessions: vi.fn(), endCallForLostGroup: vi.fn() }))

import { syncAll } from './sync'
import { endCallForLostGroup } from '../livekit'
import { useConnectionStore } from '../../stores/connectionStore'
import { useGroupStore } from '../../stores/groupStore'
import type { DbConnection } from '../../generated'

it('leaves group state to the group subscription, so a reconnect does not empty it', () => {
  // On a reconnect the required subscription applies first, while the new
  // connection's group tables are still empty. syncAll used to copy that
  // emptiness into the store, and an open group view redirected away.
  useConnectionStore.setState({ identity: 'me' })
  const group = { id: 3, name: 'Trip', ownerIdentity: 'me', createdAt: '' }
  useGroupStore.setState({ supported: true, groups: [group], messagesByGroup: { 3: [] } })
  const empty = { iter: () => [][Symbol.iterator]() }
  const conn = { db: new Proxy({}, { get: () => empty }) } as unknown as DbConnection

  syncAll(conn)

  expect(useGroupStore.getState().groups).toEqual([group])
  expect(endCallForLostGroup).not.toHaveBeenCalled()
})
