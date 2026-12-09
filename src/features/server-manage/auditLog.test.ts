import { describe, expect, it } from 'vitest'
import type { SpaceAuditEntry } from '../../types/domain'
import { auditCategory, describeAuditEntry } from './auditLog'

const entry = (action: string, detail: string | null = null): SpaceAuditEntry => ({
  id: 1,
  serverId: 1,
  actorIdentity: 'a',
  action,
  targetIdentity: 'b',
  targetUsername: 'bob',
  detail,
  createdAt: '2026-12-06T00:00:00.000Z',
})

describe('describeAuditEntry', () => {
  it('words member, channel and space changes', () => {
    expect(describeAuditEntry(entry('member.ban', 'spam'), '@bob')).toBe('banned @bob: “spam”')
    expect(describeAuditEntry(entry('member.timeout', '600'), '@bob')).toBe('timed out @bob for 10 minutes')
    expect(describeAuditEntry(entry('member.timeout', '90'), '@bob')).toBe('timed out @bob for 90 seconds')
    expect(describeAuditEntry(entry('member.role', 'moderator'), '@bob')).toBe('made @bob a moderator')
    expect(describeAuditEntry(entry('member.role_add', 'Helper'), '@bob')).toBe('gave @bob the role “Helper”')
    expect(describeAuditEntry(entry('member.role_remove', 'Helper'), '@bob')).toBe('took the role “Helper” from @bob')
    expect(describeAuditEntry(entry('role.create', 'Helper'), '')).toBe('created the role “Helper”')
    expect(describeAuditEntry(entry('channel.access', 'staff'), '')).toBe('changed who can see #staff')
    expect(describeAuditEntry(entry('channel.delete', 'news'), '')).toBe('deleted #news')
    expect(describeAuditEntry(entry('space.discovery', 'unlisted'), '')).toBe('removed the space from Discover')
  })

  it('falls back to the raw key for actions this client does not know', () => {
    expect(describeAuditEntry(entry('space.something_new'), '')).toBe('space.something_new')
  })
})

describe('auditCategory', () => {
  it('groups actions for the filter', () => {
    expect(auditCategory('space.transfer_ownership')).toBe('members')
    expect(auditCategory('section.delete')).toBe('channels')
    expect(auditCategory('join_request.approve')).toBe('invites')
    expect(auditCategory('space.rename')).toBe('space')
    expect(auditCategory('role.move')).toBe('roles')
  })
})
