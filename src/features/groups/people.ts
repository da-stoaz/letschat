import { useMemo } from 'react'
import { useConnectionStore } from '../../stores/connectionStore'
import { isBlockedBy, useFriendsStore } from '../../stores/friendsStore'
import { useGroupStore, groupLabel } from '../../stores/groupStore'
import { useUsersStore } from '../../stores/usersStore'
import { sameIdentity } from '../../lib/spacetimedb/mappers'
import { parseMessageAttachments } from '../chat/attachmentPayload'
import { formatDmPreview } from '../dm/systemMessages'
import type { GroupConversation, Identity, User } from '../../types/domain'

export interface Person {
  identity: Identity
  label: string
  username: string
  avatarUrl: string | null
}

function toPerson(identity: Identity, user: User | undefined): Person {
  return {
    identity,
    label: user?.displayName || user?.username || identity.slice(0, 12),
    username: user?.username ?? identity.slice(0, 12),
    avatarUrl: user?.avatarUrl ?? null,
  }
}

/** Accepted friends — the only people the module lets you add to a group. */
export function useAcceptedFriends(): Person[] {
  const me = useConnectionStore((s) => s.identity)
  const friends = useFriendsStore((s) => s.friends)
  const users = useUsersStore((s) => s.byIdentity)
  return useMemo(() => {
    if (!me) return []
    return friends
      .filter((friend) => friend.status === 'Accepted')
      .map((friend) => (sameIdentity(friend.userA, me) ? friend.userB : friend.userA))
      .map((identity) => toPerson(identity, users[identity]))
      .sort((a, b) => a.label.localeCompare(b.label))
  }, [friends, me, users])
}

/** A group's members, earliest-joined first. */
export function useGroupMembers(groupId: number): Person[] {
  const members = useGroupStore((s) => s.membersByGroup[groupId])
  const users = useUsersStore((s) => s.byIdentity)
  return useMemo(
    () => (members ?? []).map((member) => toPerson(member.userIdentity, users[member.userIdentity])),
    [members, users],
  )
}

/** Display names for every group, keyed by id (name, or the other members). */
export function useGroupLabels(): Record<number, string> {
  const me = useConnectionStore((s) => s.identity)
  const groups = useGroupStore((s) => s.groups)
  const membersByGroup = useGroupStore((s) => s.membersByGroup)
  const users = useUsersStore((s) => s.byIdentity)
  return useMemo(() => {
    const labels: Record<number, string> = {}
    for (const group of groups) labels[group.id] = labelFor(group)
    return labels

    function labelFor(group: GroupConversation): string {
      const others = (membersByGroup[group.id] ?? [])
        .filter((member) => !me || !sameIdentity(member.userIdentity, me))
        .map((member) => toPerson(member.userIdentity, users[member.userIdentity]).label)
      return groupLabel(group, others)
    }
  }, [groups, me, membersByGroup, users])
}

export interface GroupRowData {
  group: GroupConversation
  label: string
  preview: string
  /** Last message, or creation for an empty group — for sorting with DMs. */
  activeAt: string
  unread: number
  inCall: boolean
}

function preview(content: string): string {
  const { text, attachments } = parseMessageAttachments(formatDmPreview(content))
  return text.trim() || (attachments.length > 0 ? 'Attachment' : '')
}

/** The caller's groups as conversation rows; empty on servers without group DMs. */
export function useGroupRows(): GroupRowData[] {
  const supported = useGroupStore((s) => s.supported)
  const groups = useGroupStore((s) => s.groups)
  const messagesByGroup = useGroupStore((s) => s.messagesByGroup)
  const unreadByGroup = useGroupStore((s) => s.unreadByGroup)
  const voiceByGroup = useGroupStore((s) => s.voiceByGroup)
  const blocked = useFriendsStore((s) => s.blocked)
  const labels = useGroupLabels()
  return useMemo(() => {
    if (!supported) return []
    return groups.map((group) => {
      const last = (messagesByGroup[group.id] ?? []).findLast((message) => !isBlockedBy(blocked, message.senderIdentity)) ?? null
      return {
        group,
        label: labels[group.id] ?? 'Group',
        preview: last ? preview(last.content) : '',
        activeAt: last?.sentAt ?? group.createdAt,
        unread: unreadByGroup[group.id] ?? 0,
        inCall: (voiceByGroup[group.id] ?? []).length > 0,
      }
    })
  }, [blocked, groups, labels, messagesByGroup, supported, unreadByGroup, voiceByGroup])
}
