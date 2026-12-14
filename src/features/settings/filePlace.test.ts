import { expect, it } from 'vitest'
import { filePlace } from './filePlace'

it('reads the place from each key shape', () => {
  expect(filePlace('uploads/ch/12/alice/a.png')).toEqual({ kind: 'channel', channelId: 12 })
  expect(filePlace('uploads/dm/alice/bob/a.png')).toEqual({ kind: 'dm', partner: 'bob' })
  expect(filePlace('uploads/grp/3/alice/a.png')).toEqual({ kind: 'group', groupId: 3 })
  expect(filePlace('uploads/avatar/alice/a.png')).toEqual({ kind: 'avatar' })
  expect(filePlace('uploads/icon/7/alice/a.png')).toEqual({ kind: 'icon', serverId: 7 })
  expect(filePlace('uploads/2026/01/02/alice/a.png')).toEqual({ kind: 'older' })
})
