import { create } from 'zustand'
import type { Block, Friend } from '../types/domain'

interface FriendsState {
  friends: Friend[]
  blocked: Block[]
  setFriends: (friends: Friend[]) => void
  setBlocked: (blocked: Block[]) => void
}

export const useFriendsStore = create<FriendsState>((set) => ({
  friends: [],
  blocked: [],
  setFriends: (friends) => set({ friends }),
  setBlocked: (blocked) => set({ blocked }),
}))

/**
 * Whether the caller blocked `identity`. Blocks don't gate group messages, so
 * group views, previews, unread counts and notifications skip such senders.
 */
export function isBlockedBy(blocked: Block[], identity: string): boolean {
  const key = identity.trim().toLowerCase()
  return blocked.some((row) => row.blocked.trim().toLowerCase() === key)
}
