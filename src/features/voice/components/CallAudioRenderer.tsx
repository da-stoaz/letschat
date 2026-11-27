import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Button } from '@/components/ui/button'
import { Track, type RemoteAudioTrack, type Room } from 'livekit-client'
import { useLiveKitRoom } from '../../../lib/livekit'
import { dmVoiceRoomKey } from '../../../lib/livekit'
import { normalizeIdentity } from '../../../layouts/app-layout/helpers'
import { useConnectionStore } from '../../../stores/connectionStore'
import { useDmVoiceSessionStore } from '../../../stores/dmVoiceSessionStore'
import { useDmVoiceStore } from '../../../stores/dmVoiceStore'
import { useMediaDeviceStore } from '../../../stores/mediaDeviceStore'
import { callTrackVolume, useCallAudioStore } from '../../../stores/callAudioStore'
import { useVoiceSessionStore } from '../../../stores/voiceSessionStore'
import { useGroupStore } from '../../../stores/groupStore'
import { useVoiceStore } from '../../../stores/voiceStore'
import { useNoiseFilter } from '../hooks/useNoiseFilter'
import { createCallAudioPlayback } from '../callAudioPlayback'
import { remoteAudioTracks } from '../remoteAudioTracks'

type PlaybackReporter = (key: string, retry: (() => void) | null) => void

type SinkCapableElement = HTMLAudioElement & {
  setSinkId?: (sinkId: string) => Promise<void>
}

/**
 * Renders one hidden, persistently mounted <audio> sink for a single remote
 * audio track. Mounted from {@link CallAudioRenderer} at the app-shell level so
 * call audio keeps playing while navigating between channels/views (the voice
 * panels that own the visible media tiles unmount on navigation).
 */
function RemoteTrackAudioSink({
  track,
  volume,
  sinkId,
  playbackKey,
  onPlaybackBlocked,
}: {
  track: RemoteAudioTrack
  volume: number
  sinkId: string | null
  playbackKey: string
  onPlaybackBlocked: PlaybackReporter
}) {
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const playbackRef = useRef<ReturnType<typeof createCallAudioPlayback> | null>(null)
  const mediaStreamTrack = track.mediaStreamTrack

  useEffect(() => {
    const element = audioRef.current
    if (!element) return

    const playback = createCallAudioPlayback(mediaStreamTrack, element, 0, blocked => {
      onPlaybackBlocked(playbackKey, blocked ? playback.retry : null)
    })
    playbackRef.current = playback
    playback.retry()

    return () => {
      playback.dispose()
      playbackRef.current = null
      onPlaybackBlocked(playbackKey, null)
    }
  }, [track, mediaStreamTrack, playbackKey, onPlaybackBlocked])

  useEffect(() => {
    playbackRef.current?.setVolume(volume)
  }, [track, mediaStreamTrack, volume])

  useEffect(() => {
    const element = audioRef.current as SinkCapableElement | null
    if (!element || !sinkId || typeof element.setSinkId !== 'function') return
    void element.setSinkId(sinkId).catch(() => undefined)
  }, [track, sinkId])

  return (
    <audio ref={audioRef} autoPlay muted={volume === 0} data-letschat-audio="remote" data-playback-key={playbackKey} aria-label="Call participant audio">
      {/* Live WebRTC audio has no caption source; satisfies media-caption a11y rules. */}
      <track kind="captions" />
    </audio>
  )
}

/**
 * Attaches every remote audio track in a room to a persistent hidden sink.
 * Applies listener volume levels, deafen, and the selected output device.
 */
function RoomAudioSinks({
  room,
  deafened,
  sinkId,
  scope,
  onPlaybackBlocked,
}: {
  room: Room | null
  deafened: boolean
  sinkId: string | null
  scope: string
  onPlaybackBlocked: PlaybackReporter
}) {
  const { remoteParticipants } = useLiveKitRoom(room)
  const preferences = useCallAudioStore()

  const sinks = useMemo(
    () => remoteAudioTracks(remoteParticipants, room?.localParticipant.identity),
    [remoteParticipants, room],
  )

  return (
    <>
      {sinks.map(({ key, identity, track }) => (
        <RemoteTrackAudioSink key={key} track={track}
          volume={callTrackVolume(preferences, identity, track.source === Track.Source.ScreenShareAudio ? 'screen' : 'voice', deafened)} sinkId={sinkId}
          playbackKey={`${scope}:${key}`} onPlaybackBlocked={onPlaybackBlocked} />
      ))}
    </>
  )
}

/**
 * App-shell-level renderer that keeps call audio playing regardless of which
 * view is mounted. Without this, navigating away from a voice channel/DM call
 * page would tear down the only audio sinks and silence the (still connected)
 * call. Renders nothing visible.
 */
export function CallAudioRenderer() {
  const [blockedSinks, setBlockedSinks] = useState<Record<string, () => void>>({})
  const onPlaybackBlocked = useCallback<PlaybackReporter>((key, retry) => {
    setBlockedSinks(current => {
      if (current[key] === (retry ?? undefined)) return current
      const next = { ...current }
      if (retry) next[key] = retry
      else delete next[key]
      return next
    })
  }, [])
  const selfIdentity = useConnectionStore((s) => s.identity)
  const voiceRoom = useVoiceSessionStore((s) => s.room)
  const joinedVoiceChannelId = useVoiceSessionStore((s) => s.joinedChannelId)
  const joinedGroupId = useVoiceSessionStore((s) => s.joinedGroupId)
  const participantsByGroup = useGroupStore((s) => s.voiceByGroup)
  const dmRoom = useDmVoiceSessionStore((s) => s.room)
  const joinedDmPartnerIdentity = useDmVoiceSessionStore((s) => s.joinedPartnerIdentity)
  const participantsByChannel = useVoiceStore((s) => s.participantsByChannel)
  const participantsByDmRoom = useDmVoiceStore((s) => s.participantsByRoom)
  const audioOutputId = useMediaDeviceStore((s) => s.audioOutputId)

  // Keep the local noise filter applied to the local mic of whichever call is
  // active, regardless of which view is mounted.
  useNoiseFilter(voiceRoom)
  useNoiseFilter(dmRoom)

  const serverDeafened = useMemo(() => {
    if (!selfIdentity) return false
    const rows = joinedGroupId !== null ? participantsByGroup[joinedGroupId]
      : joinedVoiceChannelId !== null ? participantsByChannel[joinedVoiceChannelId] : undefined
    const self = (rows ?? []).find(
      (participant) => normalizeIdentity(participant.userIdentity) === normalizeIdentity(selfIdentity),
    )
    return self?.deafened ?? false
  }, [joinedGroupId, joinedVoiceChannelId, participantsByChannel, participantsByGroup, selfIdentity])

  const dmDeafened = useMemo(() => {
    if (!selfIdentity || !joinedDmPartnerIdentity) return false
    const roomKey = dmVoiceRoomKey(selfIdentity, joinedDmPartnerIdentity)
    const self = (participantsByDmRoom[roomKey] ?? []).find(
      (participant) => normalizeIdentity(participant.userIdentity) === normalizeIdentity(selfIdentity),
    )
    return self?.deafened ?? false
  }, [joinedDmPartnerIdentity, participantsByDmRoom, selfIdentity])

  return (
    <>
      <div className="sr-only" aria-hidden>
        <RoomAudioSinks room={voiceRoom} deafened={serverDeafened} sinkId={audioOutputId}
          scope={joinedGroupId !== null ? `group:${joinedGroupId}` : `channel:${joinedVoiceChannelId}`} onPlaybackBlocked={onPlaybackBlocked} />
        <RoomAudioSinks room={dmRoom} deafened={dmDeafened} sinkId={audioOutputId}
          scope={`dm:${joinedDmPartnerIdentity}`} onPlaybackBlocked={onPlaybackBlocked} />
      </div>
      {(voiceRoom || dmRoom) && Object.keys(blockedSinks).length > 0 ? createPortal(
        <div role="status" className="fixed inset-x-3 bottom-[max(.75rem,env(safe-area-inset-bottom))] z-[1300] mx-auto flex max-w-md flex-wrap items-center justify-between gap-2 rounded-xl border bg-popover p-3 text-sm text-popover-foreground shadow-lg">
          <span>Call audio could not play.</span>
          <Button onClick={() => { Object.values(blockedSinks).forEach(retry => retry()) }}>Enable audio</Button>
        </div>, document.body,
      ) : null}
    </>
  )
}
