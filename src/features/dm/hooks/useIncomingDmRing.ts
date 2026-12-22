import { useEffect, useMemo, useRef } from 'react'
import { toast } from 'sonner'
import { isQuietHoursActive, notify } from '../../../lib/notifications'
import { loopSound } from '../../../lib/sounds'
import { RING_MS } from '../../voice/callSounds'
import type { DmVoiceParticipant, Identity, User } from '../../../types/domain'

function normalizeIdentity(value: string | null | undefined): string {
  if (!value) return ''
  return value.trim().toLowerCase()
}

function sameIdentity(left: string | null | undefined, right: string | null | undefined): boolean {
  return normalizeIdentity(left) !== '' && normalizeIdentity(left) === normalizeIdentity(right)
}

type IncomingDmCall = {
  roomKey: string
  callerIdentity: Identity
  partnerIdentity: Identity
  callerLabel: string
}

type RingingState = {
  roomKey: string
  stopTone: (() => void) | null
  toastId: string | number | null
  timeoutId: number | null
}

function findIncomingDmCall(
  participantsByRoom: Record<string, DmVoiceParticipant[]>,
  selfIdentity: Identity | null,
  usersByIdentity: Record<Identity, User>,
): IncomingDmCall | null {
  if (!selfIdentity) return null

  for (const [roomKey, rows] of Object.entries(participantsByRoom)) {
    if (rows.length !== 1) continue

    const caller = rows[0]
    if (sameIdentity(caller.userIdentity, selfIdentity)) continue

    const roomIncludesSelf = sameIdentity(caller.userA, selfIdentity) || sameIdentity(caller.userB, selfIdentity)
    if (!roomIncludesSelf) continue

    const partnerIdentity = sameIdentity(caller.userA, selfIdentity) ? caller.userB : caller.userA

    const knownUser = Object.values(usersByIdentity).find((user) => sameIdentity(user.identity, caller.userIdentity))
    const callerLabel = knownUser?.displayName || knownUser?.username || caller.userIdentity.slice(0, 12)

    return {
      roomKey,
      callerIdentity: caller.userIdentity,
      partnerIdentity,
      callerLabel,
    }
  }

  return null
}

export function useIncomingDmRing({
  participantsByRoom,
  usersByIdentity,
  selfIdentity,
  mutedUsers,
  activeDmIdentity,
  joinedDmPartnerIdentity,
  dmJoining,
  onOpenDm,
}: {
  participantsByRoom: Record<string, DmVoiceParticipant[]>
  usersByIdentity: Record<Identity, User>
  selfIdentity: Identity | null
  mutedUsers: Record<Identity, boolean>
  activeDmIdentity: Identity | null
  joinedDmPartnerIdentity: Identity | null
  dmJoining: boolean
  onOpenDm: (identity: Identity) => void
}) {
  const incoming = useMemo(
    () => findIncomingDmCall(participantsByRoom, selfIdentity, usersByIdentity),
    [participantsByRoom, selfIdentity, usersByIdentity],
  )

  const ringingRef = useRef<RingingState | null>(null)
  const dismissedRoomKeyRef = useRef<string | null>(null)

  useEffect(() => {
    const incomingMuted =
      incoming !== null &&
      Object.entries(mutedUsers).some(
        ([identity, muted]) => muted && sameIdentity(identity, incoming.callerIdentity),
      )

    const shouldSilenceForActiveConversation =
      incoming !== null && (sameIdentity(activeDmIdentity, incoming.partnerIdentity) || sameIdentity(joinedDmPartnerIdentity, incoming.partnerIdentity) || dmJoining)

    if (incoming === null || shouldSilenceForActiveConversation || incomingMuted) {
      const previous = ringingRef.current
      if (previous) {
        previous.stopTone?.()
        if (previous.timeoutId !== null) {
          window.clearTimeout(previous.timeoutId)
        }
        if (previous.toastId !== null) {
          toast.dismiss(previous.toastId)
        }
      }
      ringingRef.current = null
      // Reset dismissal once there is no incoming call state.
      if (incoming === null) {
        dismissedRoomKeyRef.current = null
      }
      return
    }

    if (dismissedRoomKeyRef.current === incoming.roomKey) {
      return
    }

    if (ringingRef.current?.roomKey === incoming.roomKey) {
      return
    }

    const previous = ringingRef.current
    if (previous) {
      previous.stopTone?.()
      if (previous.timeoutId !== null) {
        window.clearTimeout(previous.timeoutId)
      }
      if (previous.toastId !== null) {
        toast.dismiss(previous.toastId)
      }
    }

    const stopTone = isQuietHoursActive() ? null : loopSound('ring')
    void notify('incoming_call', {
      callerLabel: incoming.callerLabel,
      dedupeKey: incoming.roomKey,
    })

    const toastId = toast('Incoming DM call', {
      description: `${incoming.callerLabel} is calling you`,
      duration: Infinity,
      action: {
        label: 'Open',
        onClick: () => onOpenDm(incoming.partnerIdentity),
      },
      cancel: {
        label: 'Dismiss',
        onClick: () => {
          const state = ringingRef.current
          state?.stopTone?.()
          if (state?.timeoutId !== null && state?.timeoutId !== undefined) {
            window.clearTimeout(state.timeoutId)
          }
          if (state?.toastId !== null && state?.toastId !== undefined) {
            toast.dismiss(state.toastId)
          }
          dismissedRoomKeyRef.current = incoming.roomKey
          ringingRef.current = null
        },
      },
    })

    const timeoutId = window.setTimeout(() => {
      const state = ringingRef.current
      if (!state || state.roomKey !== incoming.roomKey) return
      state.stopTone?.()
      toast.dismiss(toastId)
      ringingRef.current = null
    }, RING_MS)

    ringingRef.current = {
      roomKey: incoming.roomKey,
      stopTone,
      toastId,
      timeoutId,
    }
  }, [activeDmIdentity, dmJoining, incoming, joinedDmPartnerIdentity, mutedUsers, onOpenDm])
}
