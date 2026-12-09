import type { SpaceAuditEntry } from '../../types/domain'

export type AuditCategory = 'space' | 'roles' | 'channels' | 'members' | 'messages' | 'invites'

export const AUDIT_CATEGORY_LABELS: Record<AuditCategory, string> = {
  space: 'Space settings',
  roles: 'Roles',
  channels: 'Channels',
  members: 'Members',
  messages: 'Messages & pins',
  invites: 'Invites & requests',
}

export function auditCategory(action: string): AuditCategory {
  if (action.startsWith('role.')) return 'roles'
  if (action.startsWith('channel.') || action.startsWith('section.')) return 'channels'
  if (action.startsWith('member.') || action === 'space.transfer_ownership') return 'members'
  if (action.startsWith('message.')) return 'messages'
  if (action.startsWith('invite.') || action.startsWith('join_request.')) return 'invites'
  return 'space'
}

function formatDuration(secondsText: string | null): string {
  const seconds = Number(secondsText)
  if (!Number.isFinite(seconds) || seconds <= 0) return 'a while'
  const units: [number, string][] = [[86_400, 'day'], [3_600, 'hour'], [60, 'minute'], [1, 'second']]
  for (const [size, name] of units) {
    if (seconds >= size && seconds % size === 0) {
      const count = seconds / size
      return `${count} ${name}${count === 1 ? '' : 's'}`
    }
  }
  return `${seconds} seconds`
}

/**
 * What the actor did, worded to follow their name: "banned @bob". `target` is
 * the already-resolved name of `entry.targetIdentity`.
 */
export function describeAuditEntry(entry: SpaceAuditEntry, target: string): string {
  const detail = entry.detail
  const channel = `#${detail ?? 'unknown'}`
  switch (entry.action) {
    case 'space.create': return 'created the space'
    case 'space.rename': return `renamed the space to “${detail ?? ''}”`
    case 'space.icon': return 'changed the space icon'
    case 'space.invite_policy':
      return detail === 'everyone' ? 'let every member create invites' : 'limited invites to moderators'
    case 'space.discovery':
      return detail === 'listed' ? 'listed the space on Discover' : 'removed the space from Discover'
    case 'space.tags': return detail ? `set the tags to ${detail}` : 'cleared the tags'
    case 'space.unlist_by_admin': return 'removed the space from Discover (instance admin)'
    case 'space.transfer_ownership': return `transferred ownership to ${target}`
    case 'channel.create': return `created ${channel}`
    case 'channel.update': return `edited ${channel}`
    case 'channel.move': return `moved ${channel}`
    case 'channel.delete': return `deleted ${channel}`
    case 'channel.access': return `changed who can see ${channel}`
    case 'section.delete': return detail ? `deleted the section “${detail}”` : 'deleted the channels without a section'
    case 'member.kick': return `kicked ${target}`
    case 'member.ban': return detail ? `banned ${target}: “${detail}”` : `banned ${target}`
    case 'member.unban': return `unbanned ${target}`
    case 'member.timeout': return `timed out ${target} for ${formatDuration(detail)}`
    case 'member.timeout_remove': return `removed the timeout for ${target}`
    case 'role.create': return `created the role “${detail ?? ''}”`
    case 'role.update': return `edited the role “${detail ?? ''}”`
    case 'role.move': return `moved the role “${detail ?? ''}”`
    case 'role.delete': return `deleted the role “${detail ?? ''}”`
    case 'member.role_add': return `gave ${target} the role “${detail ?? ''}”`
    case 'member.role_remove': return `took the role “${detail ?? ''}” from ${target}`
    // Written by servers from before custom roles.
    case 'member.role': return `made ${target} a ${detail === 'moderator' ? 'moderator' : 'member'}`
    case 'invite.create': return 'created an invite link'
    case 'invite.delete': return 'deleted an invite link'
    case 'join_request.approve': return `approved ${target}’s request to join`
    case 'join_request.decline': return `declined ${target}’s request to join`
    case 'message.delete': return `deleted a message by ${target} in ${channel}`
    case 'message.pin': return `pinned a message by ${target} in ${channel}`
    case 'message.unpin': return `unpinned a message in ${channel}`
    default: return entry.action
  }
}
