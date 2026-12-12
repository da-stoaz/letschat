/** Where a stored file lives, read from its storage key (core-api's `StorageKey`). */
export type FilePlace =
  | { kind: 'channel'; channelId: number }
  | { kind: 'dm'; partner: string }
  | { kind: 'group'; groupId: number }
  | { kind: 'avatar' }
  | { kind: 'icon'; serverId: number }
  /** Uploaded before keys carried their scope. */
  | { kind: 'older' }

export function filePlace(storageKey: string): FilePlace {
  const [, kind, a, b] = storageKey.split('/')
  if (kind === 'ch') return { kind: 'channel', channelId: Number(a) }
  if (kind === 'dm') return { kind: 'dm', partner: b }
  if (kind === 'grp') return { kind: 'group', groupId: Number(a) }
  if (kind === 'avatar') return { kind: 'avatar' }
  if (kind === 'icon') return { kind: 'icon', serverId: Number(a) }
  return { kind: 'older' }
}
