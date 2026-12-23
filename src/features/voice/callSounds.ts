import { ConnectionState, DisconnectReason, Track, type LocalTrackPublication, type RemoteParticipant, type Room } from 'livekit-client'
import { loopSound, playSound, type SoundCue } from '../../lib/sounds'
import { useDmVoiceSessionStore } from '../../stores/dmVoiceSessionStore'
import { useDmVoiceStore } from '../../stores/dmVoiceStore'
import { useGroupStore } from '../../stores/groupStore'
import { useVoiceSessionStore } from '../../stores/voiceSessionStore'
import { useVoiceStore } from '../../stores/voiceStore'
import { currentCall, identityKey } from './currentCall'

/** How long a DM call rings, on both ends. */
export const RING_MS = 30_000
/** A network blip deletes and recreates a presence row; back within this is not a departure, unless they hung up. */
const LEAVE_GRACE_MS = 2_000

/** Cues for other people in one call. The first update is a snapshot, not a set of arrivals. */
export function createPresenceCues(play: (cue: SoundCue) => void) {
  let known: Set<string> | null = null
  const leaving = new Map<string, ReturnType<typeof setTimeout>>()
  /** Hung up, but their presence row is still there. */
  const hungUp = new Set<string>()
  return {
    update(present: Set<string>) {
      const before = known ?? present
      known = present
      for (const identity of present) {
        if (before.has(identity)) continue
        const timer = leaving.get(identity)
        if (timer === undefined) play('join')
        clearTimeout(timer)
        leaving.delete(identity)
      }
      for (const identity of before) {
        if (present.has(identity) || hungUp.delete(identity)) continue
        leaving.set(identity, setTimeout(() => {
          leaving.delete(identity)
          play('leave')
        }, LEAVE_GRACE_MS))
      }
    },
    /** They chose to leave, so there is nothing to wait for. May come before or after their row goes. */
    hangUp(identity: string) {
      const timer = leaving.get(identity)
      if (timer !== undefined) {
        clearTimeout(timer)
        leaving.delete(identity)
      } else if (known?.has(identity) && !hungUp.has(identity)) hungUp.add(identity)
      else return
      play('leave')
    },
    dispose() {
      leaving.forEach(clearTimeout)
      leaving.clear()
    },
  }
}

/** Everything that sounds while one room is connected. */
function attachRoom(room: Room, isDm: boolean) {
  const presence = createPresenceCues(playSound)
  let stopRingback: (() => void) | null = null
  let ringTimer: ReturnType<typeof setTimeout> | undefined
  let mayRing = isDm

  const endRingback = () => {
    mayRing = false
    clearTimeout(ringTimer)
    stopRingback?.()
    stopRingback = null
  }
  // A full reconnect republishes tracks while the room is still reconnecting;
  // only a change in a connected room is the person starting or stopping.
  const onShare = (cue: SoundCue) => (publication: LocalTrackPublication) => {
    if (publication.source === Track.Source.ScreenShare && room.state === ConnectionState.Connected) playSound(cue)
  }
  const onPublished = onShare('share-start')
  const onUnpublished = onShare('share-stop')
  const onParticipantDisconnected = (participant: RemoteParticipant, reason?: DisconnectReason) => {
    if (reason === DisconnectReason.CLIENT_INITIATED) presence.hangUp(identityKey(participant.identity))
  }
  room.on('participantDisconnected', onParticipantDisconnected)
  room.on('localTrackPublished', onPublished)
  room.on('localTrackUnpublished', onUnpublished)

  return {
    room,
    update(others: Set<string>, deafened: boolean) {
      presence.update(others)
      if (!mayRing) return
      if (others.size > 0 || deafened) endRingback()
      else if (!stopRingback) {
        stopRingback = loopSound('ringback')
        ringTimer = setTimeout(endRingback, RING_MS)
      }
    },
    dispose() {
      room.off('participantDisconnected', onParticipantDisconnected)
      room.off('localTrackPublished', onPublished)
      room.off('localTrackUnpublished', onUnpublished)
      presence.dispose()
      endRingback()
    },
  }
}

/** Follows the call stores until the returned function is called. */
export function startCallSounds(): () => void {
  let attached: ReturnType<typeof attachRoom> | null = null

  const sync = (announce: boolean) => {
    const call = currentCall()
    if (attached && attached.room !== call?.room) {
      // Runs before the room disconnects, so its unpublished tracks add no `share-stop`.
      attached.dispose()
      attached = null
      if (announce) playSound('leave')
    }
    if (!call) return
    if (!attached) {
      attached = attachRoom(call.room, call.isDm)
      if (announce) playSound('join')
    }
    attached.update(call.others, call.self?.deafened ?? false)
  }

  sync(false)
  const onChange = () => sync(true)
  const unsubscribe = [useVoiceSessionStore, useDmVoiceSessionStore, useVoiceStore, useDmVoiceStore, useGroupStore]
    .map((store) => store.subscribe(onChange))
  return () => {
    unsubscribe.forEach((stop) => stop())
    attached?.dispose()
    attached = null
  }
}
