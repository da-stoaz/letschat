import { useMemo, useRef, useState, type ReactElement, type ReactNode } from 'react'
import { CopyIcon, PhoneCallIcon, PhoneMissedIcon, PhoneOffIcon, PencilIcon, PinIcon, PinOffIcon, Trash2Icon, MoreHorizontalIcon, Loader2Icon } from 'lucide-react'
import { toast } from 'sonner'
import { ContextMenu as ContextMenuPrimitive } from '@base-ui/react/context-menu'
import { ContextMenu, ContextMenuContent } from '@/components/ui/context-menu'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar'
import { useTouchInput } from '../../hooks/useTouchInput'
import { shouldSubmitOnEnter } from '../chat/submitComposer'
import { ConfirmActionDialog } from '@/components/ConfirmActionDialog'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { PresenceDot } from '@/components/user/PresenceDot'
import { useUserPresentation } from '../../hooks/useUserPresentation'
import { userInitials } from '../../layouts/app-layout/helpers'
import { MessageAttachmentList } from '../chat/MessageAttachmentList'
import { UserMenuButton } from '../users/UserMenu'
import { composeMessageWithAttachments, parseMessageAttachments } from '../chat/attachmentPayload'
import type { ChatMessageAttachment } from '../../types/attachments'
import { useComposerStore } from '../../stores/composerStore'

export interface RenderableMessage {
  id: number
  senderIdentity: string
  content: string
  sentAt: string
  editedAt: string | null
  deleted: boolean
  systemKind?: 'call_started' | 'call_ended' | null
  systemMeta?: string | null
  systemMissed?: boolean
}

export interface MessageGroup {
  id: string
  senderIdentity: string
  messages: RenderableMessage[]
}

interface MessageBubbleProps {
  group: MessageGroup
  canModerate: boolean
  allowEditOwn?: boolean
  selfIdentity: string | null
  highlightMessageId?: number | null
  pinnedMessageIds?: Set<number> | null
  onTogglePin?: (message: RenderableMessage, pinned: boolean) => void
  /** The conversation's composer scope, where touch devices edit. */
  scopeKey: string
  onEditMessage: (messageId: number, content: string) => Promise<void> | void
  onDeleteMessage: (message: RenderableMessage) => Promise<void> | void
}

function sameIdentity(left: string, right: string | null): boolean {
  if (!right) return false
  return left.trim().toLowerCase() === right.trim().toLowerCase()
}

function formatTimestamp(iso: string): string {
  return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}

/**
 * Right-click (long-press) a message for its actions. Links, media and selected
 * text keep the browser's own menu (open in new tab, save image, copy).
 */
/** Taps on these keep their own behaviour instead of opening the message menu. */
const TAP_THROUGH = 'a, button, input, textarea, img, video, audio, [role="button"], [role="menuitem"]'
/** Matches the context menu's long-press delay; a press this long is not a tap. */
const LONG_PRESS_MS = 450

function InlineEditor({ text, attachments, onSave, onDone }: {
  text: string
  attachments: ChatMessageAttachment[]
  onSave: (content: string) => Promise<void> | void
  onDone: () => void
}) {
  const [draft, setDraft] = useState(text)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const empty = !draft.trim() && !attachments.length
  const save = async () => {
    if (saving || empty) return
    setSaving(true)
    setError(null)
    try {
      await onSave(composeMessageWithAttachments(draft.trim(), attachments))
      onDone()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save message.')
      setSaving(false)
    }
  }
  return (
    <div className="space-y-1.5 py-0.5">
      <Textarea
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          const composing = e.nativeEvent.isComposing || e.keyCode === 229
          if (shouldSubmitOnEnter(e.key, e.shiftKey, composing, false)) { e.preventDefault(); void save() }
          if (e.key === 'Escape' && !saving && !composing) onDone()
        }}
        className="min-h-0"
        aria-label="Edit message"
        disabled={saving}
        autoFocus
        onFocus={(e) => e.currentTarget.setSelectionRange(e.currentTarget.value.length, e.currentTarget.value.length)}
      />
      <div className="flex items-center gap-2">
        <Button size="sm" disabled={saving || empty} onClick={() => void save()}>{saving ? <Loader2Icon className="size-4 animate-spin" /> : null}{saving ? 'Saving…' : 'Save'}</Button>
        <Button size="sm" variant="ghost" disabled={saving} onClick={onDone}>Cancel</Button>
      </div>
      {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
    </div>
  )
}

function MessageContextMenu({ items, children }: { items: ReactNode; children: ReactElement }) {
  if (!items) return children
  return (
    <ContextMenu>
      <ContextMenuPrimitive.Trigger
        render={children}
        onContextMenu={(event) => {
          const target = event.target as HTMLElement
          if (window.getSelection()?.toString() || target.closest('a, img, video, audio')) event.preventBaseUIHandler()
        }}
      />
      <ContextMenuContent className="w-48">{items}</ContextMenuContent>
    </ContextMenu>
  )
}

export function MessageBubble({
  group,
  canModerate,
  allowEditOwn = true,
  selfIdentity,
  highlightMessageId = null,
  pinnedMessageIds = null,
  onTogglePin,
  scopeKey,
  onEditMessage,
  onDeleteMessage,
}: MessageBubbleProps) {
  const touch = useTouchInput()
  const sender = useUserPresentation(group.senderIdentity)
  const firstMessage = group.messages[0]
  // With a mouse, a message is edited in place. On touch it is edited in the
  // conversation's composer, which sits above the keyboard.
  const composerEditingId = useComposerStore((s) => s.drafts[scopeKey]?.editing?.messageId ?? null)
  const [inlineEditingId, setInlineEditingId] = useState<number | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<RenderableMessage | null>(null)
  const deleteTrigger = useRef<HTMLElement | null>(null)
  // Touch: a tap on a message opens its actions (a long press still does too).
  const [tappedMessageId, setTappedMessageId] = useState<number | null>(null)
  const pressStartedAt = useRef(0)
  const article = useRef<HTMLElement | null>(null)
  const confirmDelete = (message: RenderableMessage, target: HTMLElement) => {
    deleteTrigger.current = target.getAttribute('aria-label') === 'Delete message' ? target :
      article.current?.querySelector<HTMLElement>(`[data-message-id="${message.id}"] [aria-label="Message actions"]`) ?? target
    setDeleteTarget(message)
  }
  const isSystemGroup =
    group.messages.length > 0 &&
    group.messages.every((message) => Boolean(message.systemKind))

  const canDeleteGroupMessage = useMemo(
    () =>
      group.messages.reduce<Record<number, boolean>>((acc, message) => {
        acc[message.id] = canModerate || sameIdentity(message.senderIdentity, selfIdentity)
        return acc
      }, {}),
    [canModerate, group.messages, selfIdentity],
  )

  if (isSystemGroup) {
    const systemIcon =
      firstMessage.systemKind === 'call_started' ? (
        <PhoneCallIcon className="size-3.5 text-emerald-400" />
      ) : firstMessage.systemMissed ? (
        <PhoneMissedIcon className="size-3.5 text-red-400" />
      ) : (
        <PhoneOffIcon className="size-3.5 text-muted-foreground" />
      )

    return (
      <article className="px-3 py-1.5">
        <div className="flex justify-center">
          <span className="inline-flex items-center gap-1.5 rounded-full border border-border/70 bg-muted/40 px-3 py-1 text-xs text-muted-foreground">
            {systemIcon}
            {firstMessage.content}
          </span>
        </div>
        {firstMessage.systemMeta ? (
          <p className="mt-1 text-center text-xs text-muted-foreground/80">{firstMessage.systemMeta}</p>
        ) : null}
      </article>
    )
  }

  return (
    <article ref={article} className="group/bubble rounded-lg px-3 py-1 transition-colors hover:bg-muted/35">
      <div className="flex items-start gap-3.5">
        <UserMenuButton identity={group.senderIdentity} className="mt-0.5 shrink-0 cursor-pointer rounded-full transition-opacity hover:opacity-80 focus-visible:outline-2 focus-visible:outline-ring data-popup-open:opacity-80">
          <Avatar className="size-9 rounded-full">
            {sender.avatarUrl ? <AvatarImage src={sender.avatarUrl} alt={sender.displayName} /> : null}
            <AvatarFallback className="rounded-full bg-primary/10 text-xs">{userInitials(sender.displayName)}</AvatarFallback>
          </Avatar>
        </UserMenuButton>

        <div className="min-w-0 flex-1">
          <div className="mb-1.5 flex min-w-0 flex-wrap items-center gap-2">
            <UserMenuButton identity={group.senderIdentity} className="min-w-0 cursor-pointer break-words rounded-sm text-left text-sm font-semibold hover:underline focus-visible:outline-2 focus-visible:outline-ring data-popup-open:underline">{sender.displayName}</UserMenuButton>
            <PresenceDot status={sender.status} />
            <span className="text-xs text-muted-foreground">{formatTimestamp(firstMessage.sentAt)}</span>
          </div>

          <div className="space-y-1">
            {group.messages.map((message) => {
              const isOwn = sameIdentity(message.senderIdentity, selfIdentity)
              const canEdit = allowEditOwn && isOwn && !message.deleted
              const canDelete = canDeleteGroupMessage[message.id]
              const isPinned = pinnedMessageIds?.has(message.id) ?? false
              const canPin = Boolean(onTogglePin) && canModerate && !message.deleted
              const parsed = parseMessageAttachments(message.content)
              const hasText = parsed.text.trim().length > 0

              const editingInComposer = composerEditingId === message.id
              const editingInline = inlineEditingId === message.id
              const isEditing = editingInComposer || editingInline

              const isHighlighted = highlightMessageId != null && message.id === highlightMessageId
              const startEdit = () => {
                if (touch) useComposerStore.getState().startEdit(scopeKey, message.id, parsed.text, parsed.attachments)
                else setInlineEditingId(message.id)
              }
              const menuItems = message.deleted || isEditing || !(hasText || canEdit || canDelete || canPin) ? null : <>
                {hasText ? <DropdownMenuItem onClick={() => {
                  navigator.clipboard.writeText(parsed.text).then(() => toast.success('Copied'), () => toast.error('Could not copy.'))
                }}><CopyIcon />Copy text</DropdownMenuItem> : null}
                {canEdit ? <DropdownMenuItem onClick={startEdit}><PencilIcon />Edit message</DropdownMenuItem> : null}
                {canPin ? <DropdownMenuItem onClick={() => onTogglePin?.(message, !isPinned)}>{isPinned ? <PinOffIcon /> : <PinIcon />}{isPinned ? 'Unpin message' : 'Pin message'}</DropdownMenuItem> : null}
                {canDelete ? <DropdownMenuItem variant="destructive" onClick={event => confirmDelete(message, event.currentTarget)}><Trash2Icon />Delete message</DropdownMenuItem> : null}
              </>

              return (
                <MessageContextMenu key={message.id} items={menuItems}>
                <div
                  data-message-id={message.id}
                  // On touch, long-press opens the actions, so nothing reserves space
                  // beside the text, and text selection would fight the long press.
                  className={`group/message relative rounded-md transition-colors ${touch && menuItems ? 'select-none data-popup-open:bg-muted/60' : ''} ${
                    tappedMessageId === message.id ? 'bg-muted/60' : ''} ${
                    isHighlighted || editingInComposer ? 'bg-primary/15 ring-1 ring-primary/40' : ''
                  }`}
                  onPointerDown={touch && menuItems ? () => { pressStartedAt.current = Date.now() } : undefined}
                  onClick={touch && menuItems ? (event) => {
                    // Links, media and controls keep their own tap; a long press
                    // already opened the context menu.
                    if ((event.target as HTMLElement).closest(TAP_THROUGH) || Date.now() - pressStartedAt.current > LONG_PRESS_MS) return
                    setTappedMessageId(message.id)
                  } : undefined}
                >
                  {message.deleted ? (
                    <p className="text-sm italic text-muted-foreground">[message deleted]</p>
                  ) : editingInline ? (
                    <InlineEditor text={parsed.text} attachments={parsed.attachments}
                      onSave={(content) => onEditMessage(message.id, content)} onDone={() => setInlineEditingId(null)} />
                  ) : (
                    <div className="space-y-1.5">
                      <MessageAttachmentList messageKey={`${message.senderIdentity}:${message.sentAt}:${message.id}`} attachments={parsed.attachments} />
                      {parsed.removed.map((fileName, index) => (
                        <p key={`${fileName}:${index}`} className="text-xs italic text-muted-foreground">File removed: {fileName}</p>
                      ))}
                      {hasText ? (
                        <div className="message-content prose prose-invert min-w-0 max-w-full break-words text-sm text-foreground prose-p:my-0 prose-code:rounded prose-code:bg-muted prose-code:px-1 prose-code:py-0.5 prose-pre:rounded prose-pre:border prose-pre:border-border/70 prose-pre:bg-muted/70 prose-a:text-sky-400 hover:prose-a:text-sky-300">
                          <ReactMarkdown
                            remarkPlugins={[remarkGfm]}
                            components={{
                              a: ({ ...props }) => <a {...props} className="text-blue-600 underline underline-offset-2 hover:text-blue-700 dark:text-sky-400 dark:hover:text-sky-300" target="_blank" rel="noreferrer noopener" />,
                            }}
                          >
                            {parsed.text}
                          </ReactMarkdown>
                        </div>
                      ) : null}
                    </div>
                  )}
                  {!message.deleted && message.editedAt ? <span className="ml-1 text-xs text-muted-foreground">[edited]</span> : null}
                  {isPinned ? (
                    <span className="ml-1 inline-flex items-center gap-0.5 text-xs text-muted-foreground">
                      <PinIcon className="size-3" />
                    </span>
                  ) : null}

                  {touch && menuItems ? (
                    // Opened by a tap on the message; screen readers reach it directly,
                    // and a keyboard user sees it on focus.
                    <span className="absolute top-0 right-0">
                      <DropdownMenu open={tappedMessageId === message.id} onOpenChange={(open) => setTappedMessageId(open ? message.id : null)}>
                        <DropdownMenuTrigger render={<Button variant="ghost" size="icon" className="sr-only focus-visible:not-sr-only" aria-label="Message actions" />}><MoreHorizontalIcon className="size-4" /></DropdownMenuTrigger>
                        <DropdownMenuContent align="end" className="w-48">{menuItems}</DropdownMenuContent>
                      </DropdownMenu>
                    </span>
                  ) : null}
                  {!isEditing && !message.deleted && !touch && (canEdit || canDelete || canPin) ? (
                    <div className="absolute -top-3 right-1 flex items-center gap-0.5 rounded-md border border-border/70 bg-popover/95 p-0.5 opacity-0 shadow-sm backdrop-blur transition-opacity group-hover/message:opacity-100 group-focus-within/message:opacity-100">
                      {canPin ? (
                        <Button
                          size="icon-xs"
                          variant="ghost"
                          aria-label={isPinned ? 'Unpin message' : 'Pin message'}
                          onClick={() => onTogglePin?.(message, !isPinned)}
                        >
                          {isPinned ? <PinOffIcon className="size-3.5" /> : <PinIcon className="size-3.5" />}
                        </Button>
                      ) : null}
                      {canEdit ? (
                        <Button size="icon-xs" variant="ghost" aria-label="Edit message" onClick={startEdit}>
                          <PencilIcon className="size-3.5" />
                        </Button>
                      ) : null}
                      {canDelete ? (
                        <Button size="icon-xs" variant="ghost" aria-label="Delete message" onClick={event => confirmDelete(message, event.currentTarget)}>
                          <Trash2Icon className="size-3.5" />
                        </Button>
                      ) : null}
                    </div>
                  ) : null}
                </div>
                </MessageContextMenu>
              )
            })}
          </div>
        </div>
      </div>
      <ConfirmActionDialog open={deleteTarget !== null} title="Delete message?" action="Delete message"
        returnFocus={deleteTrigger}
        description={`This cannot be undone. ${deleteTarget ? parseMessageAttachments(deleteTarget.content).text.slice(0, 160) : ''}`}
        onClose={() => setDeleteTarget(null)} onConfirm={() => { if (deleteTarget) return onDeleteMessage(deleteTarget) }} />
    </article>
  )
}
