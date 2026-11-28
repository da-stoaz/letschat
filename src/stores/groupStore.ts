import { create } from 'zustand'
import { compareMessages } from '../lib/messageOrder'
import { refreshCachedRows, updateCachedRows } from './historyCache'
import type { GroupConversation, GroupMember, GroupMessage, GroupVoiceParticipant, u64 } from '../types/domain'

interface GroupState {
  groups: GroupConversation[]
  membersByGroup: Record<u64, GroupMember[]>
  /** Backfilled pages merged with the live window, oldest first — see `dmStore`. */
  messagesByGroup: Record<u64, GroupMessage[]>
  olderByGroup: Record<u64, GroupMessage[]>
  historyExhausted: Record<u64, boolean>
  voiceByGroup: Record<u64, GroupVoiceParticipant[]>
  unreadByGroup: Record<u64, number>
  /** The open group view, for notification suppression and read marking. */
  activeGroupId: u64 | null
  /**
   * Whether the server's module has group DMs: `null` until the optional
   * group subscription has applied or failed, so a reload on a group's URL
   * waits instead of treating "not loaded yet" as "not a member".
   */
  supported: boolean | null
  setSupported: (supported: boolean) => void
  setGroups: (groups: GroupConversation[], membersByGroup: Record<u64, GroupMember[]>) => void
  setMessages: (live: Record<u64, GroupMessage[]>) => void
  prependOlderMessages: (groupId: u64, older: GroupMessage[], exhausted: boolean) => void
  refreshOlderMessages: (groupId: u64, requested: GroupMessage[], refreshed: GroupMessage[], live: GroupMessage[]) => void
  setVoice: (voiceByGroup: Record<u64, GroupVoiceParticipant[]>) => void
  setUnread: (unreadByGroup: Record<u64, number>) => void
  setActiveGroupId: (groupId: u64 | null) => void
}

const EMPTY: Omit<GroupState, `set${string}` | 'prependOlderMessages' | 'refreshOlderMessages'> = {
  groups: [],
  membersByGroup: {},
  messagesByGroup: {},
  olderByGroup: {},
  historyExhausted: {},
  voiceByGroup: {},
  unreadByGroup: {},
  activeGroupId: null,
  supported: null,
}

export const GROUP_STORE_INITIAL = EMPTY

/** Union of a backfilled page and the live window, oldest first; live wins ties. */
function merge(older: GroupMessage[] | undefined, live: GroupMessage[]): GroupMessage[] {
  const byId = new Map<number, GroupMessage>()
  for (const message of older ?? []) byId.set(message.id, message)
  for (const message of live) byId.set(message.id, message)
  return [...byId.values()].sort(compareMessages)
}

/** Keep the previous array when nothing visible changed, so feeds don't re-render. */
function stable(previous: GroupMessage[] | undefined, next: GroupMessage[]): GroupMessage[] {
  if (!previous || previous.length !== next.length) return next
  return previous.every((row, i) => row.id === next[i].id && row.content === next[i].content && row.editedAt === next[i].editedAt)
    ? previous
    : next
}

export const useGroupStore = create<GroupState>((set) => ({
  ...EMPTY,
  setSupported: (supported) => set({ supported }),
  setGroups: (groups, membersByGroup) => set({ groups, membersByGroup }),
  setMessages: (live) =>
    set((state) => {
      const olderByGroup: Record<u64, GroupMessage[]> = {}
      const messagesByGroup: Record<u64, GroupMessage[]> = {}
      // A group the caller left (or whose last row was deleted) drops out of
      // the view; its cached pages go with it.
      for (const [key, rows] of Object.entries(live)) {
        const groupId = Number(key)
        const older = updateCachedRows(state.olderByGroup[groupId] ?? [], rows)
        olderByGroup[groupId] = older
        messagesByGroup[groupId] = stable(state.messagesByGroup[groupId], merge(older, rows))
      }
      return { olderByGroup, messagesByGroup }
    }),
  prependOlderMessages: (groupId, older, exhausted) =>
    set((state) => {
      const nextOlder = merge(state.olderByGroup[groupId], older)
      return {
        olderByGroup: { ...state.olderByGroup, [groupId]: nextOlder },
        messagesByGroup: { ...state.messagesByGroup, [groupId]: merge(nextOlder, state.messagesByGroup[groupId] ?? []) },
        historyExhausted: { ...state.historyExhausted, [groupId]: exhausted },
      }
    }),
  refreshOlderMessages: (groupId, requested, refreshed, live) =>
    set((state) => {
      const older = updateCachedRows(refreshCachedRows(state.olderByGroup[groupId] ?? [], requested, refreshed), live)
      return {
        olderByGroup: { ...state.olderByGroup, [groupId]: older },
        messagesByGroup: { ...state.messagesByGroup, [groupId]: merge(older, live) },
        historyExhausted: refreshed.length < requested.length
          ? { ...state.historyExhausted, [groupId]: false }
          : state.historyExhausted,
      }
    }),
  setVoice: (voiceByGroup) => set({ voiceByGroup }),
  setUnread: (unreadByGroup) =>
    set((state) => (JSON.stringify(state.unreadByGroup) === JSON.stringify(unreadByGroup) ? state : { unreadByGroup })),
  setActiveGroupId: (activeGroupId) => set({ activeGroupId }),
}))

/** What the UI calls a group: its name, or its other members' names. */
export function groupLabel(group: GroupConversation, memberNames: string[]): string {
  if (group.name) return group.name
  if (memberNames.length === 0) return 'Group'
  return memberNames.join(', ')
}
