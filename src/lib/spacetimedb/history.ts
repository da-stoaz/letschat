import { Timestamp } from 'spacetimedb'
import { callProcedure } from './connection'
import { mapDirectMessage, mapGroupMessage, mapMessage, toReducerIdentity, type DbRow } from './mappers'
import { useMessagesStore } from '../../stores/messagesStore'
import { useDmStore } from '../../stores/dmStore'
import { useGroupStore } from '../../stores/groupStore'
import type { Identity, u64 } from '../../types/domain'
import { messageTimestampMicros } from '../messageOrder'

/**
 * Paging over the history the subscription views do not carry.
 *
 * `my_channel_messages` / `my_direct_messages` deliver only the newest
 * `RECENT_MESSAGE_WINDOW` rows per channel and per conversation, so scrolling
 * past that edge asks the module for the next page instead of the client
 * holding everything from connect (BUG_ANALYSIS C3).
 */

/** Rows per request. Under the module's own `MAX_PAGE`, which clamps anyway. */
const PAGE_SIZE = 100

// In-flight guards, keyed by channel id / partner identity. Transient by
// design: a rejected call clears its key, so the next scroll retries.
const channelRequests = new Map<u64, Promise<void>>()
const dmRequests = new Map<Identity, Promise<void>>()
const groupRequests = new Map<u64, Promise<void>>()
let requestGeneration = 0

/** A response from a previous connection must not restore cleared history. */
export function cancelHistoryRequests(): void {
  requestGeneration++
  channelRequests.clear()
  dmRequests.clear()
  groupRequests.clear()
}

async function historyPage(procedure: string, scope: Record<string, unknown>, oldest: { id: number; sentAt: string }): Promise<DbRow[]> {
  const args = { ...scope, before: new Timestamp(messageTimestampMicros(oldest.sentAt)), limit: PAGE_SIZE }
  try {
    return await callProcedure<DbRow[]>(`${procedure}Page`, { ...args, beforeId: BigInt(oldest.id) })
  } catch (error) {
    // Protocol-1 backends predating the additive cursor procedures still accept
    // the timestamp API. Never turn a timeout or an authorization failure into
    // a successful empty page. Equal-timestamp paging needs an upgraded module.
    if (String(error) !== 'No such procedure') throw error
    return callProcedure<DbRow[]>(procedure, args)
  }
}

/**
 * Fetch the page of channel history directly older than what is loaded.
 *
 * A no-op while a request for that channel is in flight, once the module has
 * reported the channel exhausted, or before the subscription has delivered
 * anything to page back from.
 */
export async function loadOlderChannelMessages(channelId: u64): Promise<void> {
  const generation = requestGeneration
  const existing = channelRequests.get(channelId)
  if (existing) return existing

  const store = useMessagesStore.getState()
  if (store.historyExhausted[channelId]) return
  const oldest = (store.messagesByChannel[channelId] ?? [])[0]
  if (!oldest) return

  const pending = (async () => {
    try {
      const rows = await historyPage('loadOlderChannelMessages', {
        channelId: BigInt(channelId),
      }, oldest)
      if (generation !== requestGeneration) return
      // A short page means the module had nothing more to give.
      useMessagesStore.getState().prependOlderMessages(channelId, rows.map(mapMessage), rows.length < PAGE_SIZE)
    } finally {
      if (generation === requestGeneration) channelRequests.delete(channelId)
    }
  })()
  channelRequests.set(channelId, pending)
  return pending
}

/** The DM equivalent of {@link loadOlderChannelMessages}, per conversation. */
export async function loadOlderDirectMessages(partner: Identity): Promise<void> {
  const generation = requestGeneration
  const existing = dmRequests.get(partner)
  if (existing) return existing

  const store = useDmStore.getState()
  if (store.historyExhausted[partner]) return
  const oldest = (store.conversations[partner] ?? [])[0]
  if (!oldest) return

  const pending = (async () => {
    try {
      const rows = await historyPage('loadOlderDirectMessages', {
        partner: toReducerIdentity(partner),
      }, oldest)
      if (generation !== requestGeneration) return
      useDmStore
        .getState()
        .prependOlderMessages(partner, rows.map(mapDirectMessage), rows.length < PAGE_SIZE)
    } finally {
      if (generation === requestGeneration) dmRequests.delete(partner)
    }
  })()
  dmRequests.set(partner, pending)
  return pending
}

/** The group equivalent of {@link loadOlderChannelMessages}. */
export async function loadOlderGroupMessages(groupId: u64): Promise<void> {
  const generation = requestGeneration
  const existing = groupRequests.get(groupId)
  if (existing) return existing

  const store = useGroupStore.getState()
  if (store.historyExhausted[groupId]) return
  const oldest = (store.messagesByGroup[groupId] ?? [])[0]
  if (!oldest) return

  const pending = (async () => {
    try {
      const args = {
        groupId: BigInt(groupId),
        before: new Timestamp(messageTimestampMicros(oldest.sentAt)),
        beforeId: BigInt(oldest.id),
        limit: PAGE_SIZE,
      }
      const rows = await callProcedure<DbRow[]>('loadOlderGroupMessagesPage', args)
      if (generation !== requestGeneration) return
      useGroupStore.getState().prependOlderMessages(groupId, rows.map(mapGroupMessage), rows.length < PAGE_SIZE)
    } finally {
      if (generation === requestGeneration) groupRequests.delete(groupId)
    }
  })()
  groupRequests.set(groupId, pending)
  return pending
}

/** Pin previews must not change the history cursor or create holes in paging. */
export async function loadPinnedChannelMessages(channelId: u64) {
  const rows = await callProcedure<DbRow[]>('loadPinnedChannelMessages', { channelId: BigInt(channelId) })
  return rows.map(mapMessage)
}

/** Page continuously so jumping to an old pin never skips intervening messages. */
export async function loadChannelMessage(channelId: u64, messageId: number) {
  while (!useMessagesStore.getState().messagesByChannel[channelId]?.some(row => row.id === messageId)) {
    const store = useMessagesStore.getState()
    if (store.historyExhausted[channelId]) throw new Error('This message is no longer available.')
    const count = store.messagesByChannel[channelId]?.length ?? 0
    // Each page supplies the next cursor; parallel requests would fetch the same page.
    // oxlint-disable-next-line react-doctor/async-await-in-loop -- Cursor-dependent pagination must stay sequential.
    await loadOlderChannelMessages(channelId)
    if ((useMessagesStore.getState().messagesByChannel[channelId]?.length ?? 0) === count) {
      throw new Error('Could not load this message. Please try again.')
    }
  }
}
