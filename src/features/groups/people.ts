import { useMemo } from 'react'
import { useConnectionStore } from '../../stores/connectionStore'
import { useFriendsStore } from '../../stores/friendsStore'
import { useGroupStore, groupLabel } from '../../stores/groupStore'
import { useUsersStore } from '../../stores/usersStore'
import { sameIdentity } from '../../lib/spacetimedb/mappers'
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
