import { create } from 'zustand'
import type { ChatMessageAttachment } from '../types/attachments'

export type UploadStage = 'requesting' | 'uploading' | 'confirming' | 'done' | 'failed'
export type QueuedFile = { id: string; file: File; attachment?: ChatMessageAttachment }
export type OutgoingMessage = {
  text: string
  files: QueuedFile[]
  stages: Record<string, UploadStage>
  progress: Record<string, number>
  error: string | null
}
/** A message being edited in the composer, and the draft it set aside. */
export type EditingMessage = { messageId: number; attachments: ChatMessageAttachment[]; savedText: string }
export type ComposerDraft = {
  outgoing: OutgoingMessage | null
  editing: EditingMessage | null
  text: string
  files: QueuedFile[]
  stages: Record<string, UploadStage>
  progress: Record<string, number>
  error: string | null
  submitting: boolean
  operation: number
  sent: number
}
export const EMPTY_DRAFT: ComposerDraft = {
  outgoing: null, editing: null, text: '', files: [], stages: {}, progress: {}, error: null, submitting: false, operation: 0, sent: 0,
}
let nextOperation = 0

export const useComposerStore = create<{
  drafts: Record<string, ComposerDraft>
  update: (scope: string, patch: Partial<ComposerDraft>, operation?: number) => void
  beginSend: (scope: string, retry?: boolean) => ComposerDraft | null
  /** Loads a sent message into the composer; the unsent draft comes back on endEdit. */
  startEdit: (scope: string, messageId: number, text: string, attachments: ChatMessageAttachment[]) => void
  endEdit: (scope: string) => void
  reset: () => void
}>((set, get) => ({
  drafts: {},
  update: (scope, patch, operation) => set(state => {
    const draft = state.drafts[scope] ?? EMPTY_DRAFT
    // A completed task from a cleared session must not recreate its draft.
    if (operation !== undefined && draft.operation !== operation) return state
    return { drafts: { ...state.drafts, [scope]: { ...draft, ...patch } } }
  }),
  beginSend: (scope, retry = false) => {
    const draft = get().drafts[scope] ?? EMPTY_DRAFT
    if (draft.submitting || (draft.outgoing && !retry)) return null
    const content = retry ? draft.outgoing : draft
    if (!content || (!content.text.trim() && !content.files.length)) return null
    const outgoing = { text: content.text, files: content.files, stages: content.stages, progress: content.progress, error: null }
    const sending = { ...draft, ...(retry ? {} : { text: '', files: [], stages: {}, progress: {} }), outgoing, submitting: true, error: null, operation: ++nextOperation }
    set(state => ({ drafts: { ...state.drafts, [scope]: sending } }))
    return { ...sending, ...outgoing }
  },
  startEdit: (scope, messageId, text, attachments) => set(state => {
    const draft = state.drafts[scope] ?? EMPTY_DRAFT
    const savedText = draft.editing ? draft.editing.savedText : draft.text
    return { drafts: { ...state.drafts, [scope]: { ...draft, text, error: null, editing: { messageId, attachments, savedText } } } }
  }),
  endEdit: (scope) => set(state => {
    const draft = state.drafts[scope]
    if (!draft?.editing) return state
    return { drafts: { ...state.drafts, [scope]: { ...draft, text: draft.editing.savedText, error: null, editing: null } } }
  }),
  reset: () => set({ drafts: {} }),
}))
