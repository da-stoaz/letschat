import { useEffect, useMemo, useState } from 'react'
import { Navigate } from 'react-router-dom'
import { UsersIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { CompactBack } from '../../components/CompactBack'
import { reducers } from '../../lib/spacetimedb'
import { loadOlderGroupMessages } from '../../lib/spacetimedb/history'
import { sameIdentity } from '../../lib/spacetimedb/mappers'
import { useComposerStore } from '../../stores/composerStore'
import { useConnectionStore } from '../../stores/connectionStore'
import { useFriendsStore } from '../../stores/friendsStore'
import { useGroupStore } from '../../stores/groupStore'
import { ChatComposer } from '../chat/ChatComposer'
import { ChatMessageFeed } from '../chat/ChatMessageFeed'
import { composeMessageWithAttachments } from '../chat/attachmentPayload'
import { GroupMembersSheet } from './GroupMembersSheet'
import { useGroupLabels, useGroupMembers } from './people'
import type { GroupMessage } from '../../types/domain'

const EMPTY: GroupMessage[] = []

export function GroupView({ groupId }: { groupId: number }) {
  const scopeKey = `group:${groupId}`
  const selfIdentity = useConnectionStore((s) => s.identity)
  const synced = useConnectionStore((s) => s.synced)
  const group = useGroupStore((s) => s.groups.find((g) => g.id === groupId) ?? null)
  const messages = useGroupStore((s) => s.messagesByGroup[groupId] ?? EMPTY)
  const historyExhausted = useGroupStore((s) => Boolean(s.historyExhausted[groupId]))
  const blocked = useFriendsStore((s) => s.blocked)
  const members = useGroupMembers(groupId)
  const label = useGroupLabels()[groupId] ?? 'Group'
  const scrollToBottomToken = useComposerStore((s) => s.drafts[scopeKey]?.sent ?? 0)
  const [membersOpen, setMembersOpen] = useState(false)
  const isOwner = group !== null && selfIdentity !== null && sameIdentity(group.ownerIdentity, selfIdentity)

  // Blocks do not gate group messages; the viewer just doesn't see the
  // blocked person's (as Discord does).
  const renderMessages = useMemo(() => {
    const hidden = new Set(blocked.map((b) => b.blocked.toLowerCase()))
    return messages
      .filter((message) => !hidden.has(message.senderIdentity.toLowerCase()))
      .map((message) => ({
        id: message.id,
        senderIdentity: message.senderIdentity,
        content: message.content,
        sentAt: message.sentAt,
        editedAt: message.editedAt,
        deleted: false,
        systemKind: null,
        systemMeta: null,
        systemMissed: false,
      }))
  }, [blocked, messages])

  useEffect(() => {
    useGroupStore.getState().setActiveGroupId(groupId)
    return () => {
      if (useGroupStore.getState().activeGroupId === groupId) useGroupStore.getState().setActiveGroupId(null)
    }
  }, [groupId])

  const lastMessageId = messages[messages.length - 1]?.id ?? null
  const isMember = group !== null
  useEffect(() => {
    if (!isMember) return
    const markRead = () => {
      if (document.hasFocus()) reducers.markGroupRead(groupId).catch(() => undefined)
    }
    markRead()
    window.addEventListener('focus', markRead)
    return () => window.removeEventListener('focus', markRead)
  }, [groupId, isMember, lastMessageId])

  // Left, removed, or deleted: the view no longer carries the group.
  if (!group) return synced ? <Navigate to="/app/dm/friends" replace /> : null

  return (
    <section className="flex h-full min-h-0 flex-col overflow-hidden rounded-xl border border-border/70 bg-card/60">
      <header className="flex shrink-0 items-center gap-2 border-b border-border/70 px-3 py-2">
        <CompactBack />
        <div className="flex size-8 shrink-0 items-center justify-center rounded-full bg-primary/15">
          <UsersIcon className="size-4" />
        </div>
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium">{label}</p>
          <p className="truncate text-xs text-muted-foreground">{members.length} members</p>
        </div>
        <Button size="sm" variant="ghost" aria-label="Members" onClick={() => setMembersOpen(true)}>
          <UsersIcon className="size-4" />
          <span className="hidden sm:inline">Members</span>
        </Button>
      </header>

      <ChatMessageFeed
        key={`feed:${scopeKey}`}
        scopeKey={scopeKey}
        messages={renderMessages}
        onLoadOlder={() => loadOlderGroupMessages(groupId)}
        historyExhausted={historyExhausted}
        selfIdentity={selfIdentity}
        canDeleteAny={isOwner}
        allowEditOwn
        onEditMessage={async (message, newContent) => {
          await reducers.editGroupMessage(message.id, newContent)
        }}
        onDeleteMessage={async (message) => {
          await reducers.deleteGroupMessage(message.id)
        }}
        scrollToBottomToken={scrollToBottomToken}
      />

      <ChatComposer
        key={`composer:${scopeKey}`}
        scopeKey={scopeKey}
        placeholder={`Message ${label}`}
        uploadScope={{ kind: 'group', groupId }}
        typingScopeKey={scopeKey}
        typingIdentity={selfIdentity}
        onSubmit={async ({ text, attachments }) => {
          await reducers.sendGroupMessage(groupId, composeMessageWithAttachments(text, attachments))
        }}
      />

      <GroupMembersSheet
        open={membersOpen}
        onOpenChange={setMembersOpen}
        group={group}
        members={members}
        selfIdentity={selfIdentity}
      />
    </section>
  )
}
