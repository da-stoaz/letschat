import { create } from 'zustand'
import type { SpaceAuditEntry } from '../types/domain'

interface AuditLogState {
  /** False until the server's module answers the audit-log subscription; older servers never do. */
  supported: boolean
  /** Newest first, for spaces the user moderates. */
  entriesByServer: Record<number, SpaceAuditEntry[]>
  setSupported: (supported: boolean) => void
  setEntries: (entriesByServer: Record<number, SpaceAuditEntry[]>) => void
}

export const useAuditLogStore = create<AuditLogState>((set) => ({
  supported: false,
  entriesByServer: {},
  setSupported: (supported) => set({ supported }),
  setEntries: (entriesByServer) => set({ entriesByServer }),
}))
