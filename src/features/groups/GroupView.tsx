import { useEffect, useMemo, useState } from 'react'
import { Navigate, useNavigate } from 'react-router-dom'
import { PanelBottomCloseIcon, PanelBottomOpenIcon, PhoneCallIcon, UsersIcon } from 'lucide-react'
import { toast } from 'sonner'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { useIsMobile } from '../../hooks/use-mobile'
import { isCallCancelled, joinLiveKitGroupVoice } from '../../lib/livekit'
import { useVoiceSessionStore } from '../../stores/voiceSessionStore'
import { useActiveCall } from '../voice/hooks/useActiveCall'
import { CallPanel } from '../voice/components/CallPanel'
import { encodeDmSystemMessage, formatDmSystemMetadata, formatDmSystemPrimaryText, parseDmSystemMessage } from '../dm/systemMessages'
import { useUsersStore } from '../../stores/usersStore'
import { CompactBack } from '../../components/CompactBack'
import { reducers } from '../../lib/spacetimedb'
import { loadOlderGroupMessages } from '../../lib/spacetimedb/history'
import { sameIdentity } from '../../lib/spacetimedb/mappers'
import { useComposerStore } from '../../stores/composerStore'
import { useConnectionStore } from '../../stores/connectionStore'
import { isBlockedBy, useFriendsStore } from '../../stores/friendsStore'
import { useGroupStore } from '../../stores/groupStore'
import { ChatComposer } from '../chat/ChatComposer'
import { ChatMessageFeed } from '../chat/ChatMessageFeed'
import { composeMessageWithAttachments } from '../chat/attachmentPayload'
import { GroupMemberActions, GroupMembersSheet } from './GroupMembersSheet'
import { useGroupLabels, useGroupMembers } from './people'
import type { GroupMessage, GroupVoiceParticipant } from '../../types/domain'

const EMPTY: GroupMessage[] = []
const EMPTY_PARTICIPANTS: GroupVoiceParticipant[] = []

/** The call panel, only while this client's call is this group's. */
function GroupCallPanel({ groupId }: { groupId: number }) {
  const call = useActiveCall()
  if (call.groupId !== groupId) return null
  return <div className="h-[min(440px,calc(var(--app-height,100dvh)*0.45))] min-h-0"><CallPanel call={call} /></div>
}

export function GroupView({ groupId }: { groupId: number }) {
  const scopeKey = `group:${groupId}`
  const selfIdentity = useConnectionStore((s) => s.identity)
  const groupsLoaded = useGroupStore((s) => s.supported !== null)
  const group = useGroupStore((s) => s.groups.find((g) => g.id === groupId) ?? null)
  const messages = useGroupStore((s) => s.messagesByGroup[groupId] ?? EMPTY)
  const historyExhausted = useGroupStore((s) => Boolean(s.historyExhausted[groupId]))
  const blocked = useFriendsStore((s) => s.blocked)
  const members = useGroupMembers(groupId)
  const label = useGroupLabels()[groupId] ?? 'Group'
  const scrollToBottomToken = useComposerStore((s) => s.drafts[scopeKey]?.sent ?? 0)
  const [membersOpen, setMembersOpen] = useState(false)
  const navigate = useNavigate()
  const isMobile = useIsMobile()
  const users = useUsersStore((s) => s.byIdentity)
  const inCall = useGroupStore((s) => s.voiceByGroup[groupId] ?? EMPTY_PARTICIPANTS)
  const joinedHere = useVoiceSessionStore((s) => s.joinedGroupId === groupId)
  const [panelMinimized, setPanelMinimized] = useState(false)
  const isOwner = group !== null && selfIdentity !== null && sameIdentity(group.ownerIdentity, selfIdentity)

  // Blocks do not gate group messages; the viewer just doesn't see the
  // blocked person's (as Discord does).
  const renderMessages = useMemo(() => {
    return messages
      .filter((message) => !isBlockedBy(blocked, message.senderIdentity))
      .map((message) => {
        const system = parseDmSystemMessage(message.content)
        const sender = users[message.senderIdentity]
        const systemText = system ? formatDmSystemPrimaryText({
          content: message.content,
          sentAt: message.sentAt,
          senderLabel: sender?.displayName || sender?.username || 'Someone',
          partnerLabel: label,
          viewerIsSender: selfIdentity !== null && sameIdentity(message.senderIdentity, selfIdentity),
        }) : null
        return {
          id: message.id,
          senderIdentity: message.senderIdentity,
          content: systemText ?? message.content,
          sentAt: message.sentAt,
          editedAt: message.editedAt,
          deleted: false,
          systemKind: system?.kind ?? null,
          systemMeta: system ? formatDmSystemMetadata(message.sentAt) : null,
          systemMissed: system?.missed ?? false,
        }
      })
  }, [blocked, label, messages, selfIdentity, users])

  const startOrShowCall = async () => {
    const returnTo = { state: { returnTo: `/app/group/${groupId}` } }
    if (joinedHere) {
      if (isMobile) navigate('/app/call', returnTo)
      else setPanelMinimized(false)
      return
    }
    try {
      const startsCall = inCall.length === 0
      const joining = joinLiveKitGroupVoice(groupId)
      if (isMobile) navigate('/app/call', returnTo)
      await joining
      setPanelMinimized(false)
      if (startsCall) await reducers.sendGroupMessage(groupId, encodeDmSystemMessage('call_started')).catch(() => undefined)
    } catch (error) {
      if (!isCallCancelled(error)) toast.error(error instanceof Error ? error.message : 'Could not join the group call.')
    }
  }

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
  if (!group) return groupsLoaded ? <Navigate to="/app/dm/friends" replace /> : null

  return (
    <GroupMemberActions group={group} members={members} selfIdentity={selfIdentity}>
    <section className="flex h-full min-h-0 flex-col overflow-hidden rounded-xl border border-border/70 bg-card/60">
      <header className="flex shrink-0 items-center gap-2 border-b border-border/70 px-3 py-2">
        <CompactBack />
        <div className="flex size-8 shrink-0 items-center justify-center rounded-full bg-primary/15">
          <UsersIcon className="size-4" />
        </div>
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium">{label}</p>
          <p className="truncate text-xs text-muted-foreground">
            {members.length} members{inCall.length > 0 ? ` · ${inCall.length} in call` : ''}
          </p>
        </div>
        {inCall.length > 0 && !joinedHere && !isMobile ? <Badge variant="outline">In call</Badge> : null}
        {joinedHere && !isMobile ? (
          <Button size="sm" variant="ghost" aria-label={panelMinimized ? 'Show call' : 'Minimize call'} onClick={() => setPanelMinimized((v) => !v)}>
            {panelMinimized ? <PanelBottomOpenIcon className="size-4" /> : <PanelBottomCloseIcon className="size-4" />}
            <span className="hidden sm:inline">{panelMinimized ? 'Show call' : 'Minimize'}</span>
          </Button>
        ) : (
          <Button size="sm" aria-label={joinedHere ? 'Show call' : inCall.length > 0 ? 'Join call' : 'Call'} onClick={() => void startOrShowCall()}>
            <PhoneCallIcon className="size-4" />
            <span className="hidden sm:inline">{joinedHere ? 'Show call' : inCall.length > 0 ? 'Join' : 'Call'}</span>
          </Button>
        )}
        <Button size="sm" variant="ghost" aria-label="Members" onClick={() => setMembersOpen(true)}>
          <UsersIcon className="size-4" />
          <span className="hidden sm:inline">Members</span>
        </Button>
      </header>

      {joinedHere && !isMobile && !panelMinimized ? (
        <div className="min-h-0 shrink-0 border-b border-border/70 p-2">
          <GroupCallPanel groupId={groupId} />
        </div>
      ) : null}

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
    </GroupMemberActions>
  )
}
