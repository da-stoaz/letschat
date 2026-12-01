import { assertActiveCallRoom, isCallCancelled, setLocalCameraEnabled, switchRoomDevice } from '../../lib/livekit'
import { useMediaDeviceStore } from '../../stores/mediaDeviceStore'
import type { ActiveCall } from './hooks/useActiveCall'

export type DeviceKind = 'audioinput' | 'audiooutput' | 'videoinput'

/**
 * Picks the device for `kind` and remembers it for the next call. In a call it
 * also switches the live device, re-opening the mic or camera when they are on
 * so the new device (and noise filter) takes over.
 */
export async function switchCallDevice(
  call: Pick<ActiveCall, 'room' | 'muted' | 'sharingCamera' | 'setError'>,
  kind: DeviceKind,
  deviceId: string,
): Promise<void> {
  const store = useMediaDeviceStore.getState()
  const remember = { audioinput: store.setAudioInputId, audiooutput: store.setAudioOutputId, videoinput: store.setVideoInputId }[kind]
  const room = call.room
  if (!room || !deviceId) {
    remember(deviceId || null)
    return
  }
  try {
    assertActiveCallRoom(room)
    await switchRoomDevice(room, kind, deviceId)
    assertActiveCallRoom(room)
    if (kind === 'audioinput' && !call.muted) {
      await room.localParticipant.setMicrophoneEnabled(false)
      assertActiveCallRoom(room)
      await room.localParticipant.setMicrophoneEnabled(true)
      assertActiveCallRoom(room)
    }
    if (kind === 'videoinput' && call.sharingCamera) {
      await setLocalCameraEnabled(room, true, deviceId)
      assertActiveCallRoom(room)
    }
    remember(deviceId)
    call.setError(null)
  } catch (error) {
    if (!isCallCancelled(error)) {
      try { assertActiveCallRoom(room); call.setError(error instanceof Error ? error.message : 'Could not switch device.') } catch { /* Previous call ended. */ }
    }
  }
}
