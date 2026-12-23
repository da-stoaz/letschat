import { useCallback } from 'react'
import type { Room } from 'livekit-client'
import { enableMicrophone } from '../../../lib/noiseFilter'
import { screenShareOptions } from '../../../lib/screenShare'
import { playSound } from '../../../lib/sounds'
import { useMediaDeviceStore } from '../../../stores/mediaDeviceStore'
import {
  assertActiveCallRoom,
  isCallCancelled,
  getCaptureErrorMessage,
  getScreenShareErrorMessage,
  getMicrophoneUnavailableReason,
  requestMicrophonePermission,
  setLocalCameraEnabled,
  supportsMicrophoneCapture,
  switchRoomDevice,
} from '../../../lib/livekit'

type VoiceStateSnapshot = {
  muted: boolean
  deafened: boolean
  sharingCamera: boolean
  sharingScreen: boolean
}

type VoicePatch = Partial<VoiceStateSnapshot>

type UseVoiceControlActionsArgs = {
  room: Room | null
  selfState: VoiceStateSnapshot | null
  audioInputId: string | null
  videoInputId: string | null
  hasScreenCapture: boolean
  setError: (message: string | null) => void
  patchVoiceState: (patch: VoicePatch) => Promise<void>
  onLeaveRoom: () => Promise<void>
  leaveErrorMessage: string
}

export function useVoiceControlActions({
  room,
  selfState,
  audioInputId,
  videoInputId,
  hasScreenCapture,
  setError,
  patchVoiceState,
  onLeaveRoom,
  leaveErrorMessage,
}: UseVoiceControlActionsArgs) {
  const ensureMicrophoneCapture = useCallback(async () => {
    if (!supportsMicrophoneCapture()) {
      throw new Error(getMicrophoneUnavailableReason())
    }
    await requestMicrophonePermission()
  }, [])

  const onToggleMute = useCallback(async () => {
    if (!room || !selfState) return
    try {
      assertActiveCallRoom(room)
      setError(null)
      const nextMuted = !selfState.muted
      if (!nextMuted) {
        await ensureMicrophoneCapture()
        assertActiveCallRoom(room)
        if (audioInputId) {
          await switchRoomDevice(room, 'audioinput', audioInputId)
          assertActiveCallRoom(room)
        }
      }
      if (nextMuted) await room.localParticipant.setMicrophoneEnabled(false)
      else await enableMicrophone(room, () => assertActiveCallRoom(room))
      assertActiveCallRoom(room)
      await patchVoiceState({ muted: nextMuted })
      playSound(nextMuted ? 'mute' : 'unmute')
    } catch (error) {
      if (isCallCancelled(error)) return
      try { assertActiveCallRoom(room) } catch { return }
      setError(getCaptureErrorMessage('microphone', error))
    }
  }, [audioInputId, ensureMicrophoneCapture, patchVoiceState, room, selfState, setError])

  const onToggleDeafen = useCallback(async () => {
    if (!room || !selfState) return
    try {
      assertActiveCallRoom(room)
      setError(null)
      const nextDeafened = !selfState.deafened
      await patchVoiceState({ deafened: nextDeafened })
      playSound(nextDeafened ? 'deafen' : 'undeafen')
    } catch (error) {
      if (isCallCancelled(error)) return
      try { assertActiveCallRoom(room) } catch { return }
      const message = error instanceof Error ? error.message : 'Could not toggle deafen.'
      setError(message)
    }
  }, [patchVoiceState, room, selfState, setError])

  const onToggleCamera = useCallback(async () => {
    if (!room || !selfState) return
    try {
      assertActiveCallRoom(room)
      setError(null)
      const nextCamera = !selfState.sharingCamera
      await setLocalCameraEnabled(room, nextCamera, videoInputId ?? undefined)
      assertActiveCallRoom(room)
      await patchVoiceState({ sharingCamera: nextCamera })
      playSound(nextCamera ? 'camera-on' : 'camera-off')
    } catch (error) {
      if (isCallCancelled(error)) return
      try { assertActiveCallRoom(room) } catch { return }
      setError(getCaptureErrorMessage('camera', error))
    }
  }, [patchVoiceState, room, selfState, setError, videoInputId])

  const onToggleScreenShare = useCallback(async () => {
    if (!room || !selfState) return
    try {
      assertActiveCallRoom(room)
      setError(null)
      if (!hasScreenCapture) {
        setError('Screen sharing APIs are unavailable in this runtime.')
        return
      }
      const nextScreen = !room.localParticipant.isScreenShareEnabled
      const preferences = useMediaDeviceStore.getState()
      const options = screenShareOptions(preferences.screenShareQuality, preferences.screenShareAudio)
      await room.localParticipant.setScreenShareEnabled(nextScreen, options.capture, options.publish)
      assertActiveCallRoom(room)
      await patchVoiceState({ sharingScreen: room.localParticipant.isScreenShareEnabled })
    } catch (error) {
      if (isCallCancelled(error)) return
      try { assertActiveCallRoom(room) } catch { return }
      setError(getScreenShareErrorMessage(error))
    }
  }, [hasScreenCapture, patchVoiceState, room, selfState, setError])

  const onLeave = useCallback(async () => {
    setError(null)
    try {
      await onLeaveRoom()
    } catch (error) {
      const message = error instanceof Error ? error.message : leaveErrorMessage
      setError(message)
    }
  }, [leaveErrorMessage, onLeaveRoom, setError])

  return {
    onToggleMute,
    onToggleDeafen,
    onToggleCamera,
    onToggleScreenShare,
    onLeave,
  }
}
