import { useEffect, useMemo } from 'react'
import { type LocalParticipant, type RemoteParticipant } from 'livekit-client'
import { dmVoiceRoomKey, leaveLiveKitDmVoice, leaveLiveKitGroupVoice, leaveLiveKitVoice, supportsScreenCapture, useLiveKitRoom } from '../../../lib/livekit'
import { reducers } from '../../../lib/spacetimedb'
import { useConnectionStore } from '../../../stores/connectionStore'
import { useVoiceSessionStore } from '../../../stores/voiceSessionStore'
import { useDmVoiceSessionStore } from '../../../stores/dmVoiceSessionStore'
import { useVoiceStore } from '../../../stores/voiceStore'
import { useDmVoiceStore } from '../../../stores/dmVoiceStore'
import { useGroupStore } from '../../../stores/groupStore'
import { useGroupLabels } from '../../groups/people'
import { useChannelsStore } from '../../../stores/channelsStore'
import { useUsersStore } from '../../../stores/usersStore'
import { useMembersStore } from '../../../stores/membersStore'
import { useMediaDeviceStore } from '../../../stores/mediaDeviceStore'
import { buildVoiceMediaTiles } from '../mediaTiles'
import { encodeDmSystemMessage, getCallDurationSeconds } from '../../dm/systemMessages'
import { useVoiceControlActions } from './useVoiceControlActions'
import { useCameraUnavailableReason } from './useCameraUnavailableReason'
import { useOngoingCallDuration } from './useOngoingCallDuration'
import { callConnection } from '../callConnection'
import type { Channel, Identity, VoiceParticipant, DmVoiceParticipant, GroupVoiceParticipant } from '../../../types/domain'

const EMPTY: (VoiceParticipant | DmVoiceParticipant | GroupVoiceParticipant)[] = []
const key = (identity: string) => identity.trim().toLowerCase()

export function callDetails(channel: Channel | undefined, partnerIdentity: Identity | null, displayName: string | undefined, group?: { id: number; label: string } | null) {
  if (group) return { title: group.label, returnPath: `/app/group/${group.id}`, conversationPath: `/app/group/${group.id}` }
  if (partnerIdentity) return { title: displayName ?? 'Direct call', returnPath: `/app/dm/${partnerIdentity}`, conversationPath: `/app/dm/${partnerIdentity}` }
  if (channel) return { title: channel.name, returnPath: `/app/${channel.serverId}/channels`, conversationPath: `/app/${channel.serverId}/${channel.id}` }
  return { title: 'Voice call', returnPath: '/app/messages', conversationPath: null }
}

function useCallSession() {
  const voice = useVoiceSessionStore()
  const dm = useDmVoiceSessionStore()
  const selfIdentity = useConnectionStore((s) => s.identity)
  const channels = useChannelsStore((s) => s.channelsByServer)
  const voiceParticipants = useVoiceStore((s) => s.participantsByChannel)
  const dmParticipants = useDmVoiceStore((s) => s.participantsByRoom)
  const groupParticipants = useGroupStore((s) => s.voiceByGroup)
  const channelId = voice.joinedChannelId
  const groupId = voice.joinedGroupId
  const partnerIdentity = dm.joinedPartnerIdentity
  const channel = Object.values(channels).flat().find((item) => item.id === channelId)
  const isDm = partnerIdentity !== null
  const session = isDm ? dm : voice
  const active = channelId !== null || groupId !== null || partnerIdentity !== null
  const roomKey = selfIdentity && partnerIdentity ? dmVoiceRoomKey(selfIdentity, partnerIdentity) : null
  const participants = isDm
    ? (roomKey ? dmParticipants[roomKey] ?? EMPTY : EMPTY)
    : groupId !== null ? groupParticipants[groupId] ?? EMPTY
    : (channelId !== null ? voiceParticipants[channelId] ?? EMPTY : EMPTY)
  const self = participants.find((p) => key(p.userIdentity) === key(selfIdentity ?? '')) ?? null
  return { session, dm, channelId, groupId, partnerIdentity, channel, isDm, active, participants, selfIdentity, self }
}

// Presentation observes the session; mounting or minimizing a view never owns it.
export function useActiveCall() {
  const { session, dm, channelId, groupId, partnerIdentity, channel, isDm, active, participants, selfIdentity, self } = useCallSession()
  const groupLabels = useGroupLabels()
  const { room, setError } = session
  const users = useUsersStore((s) => s.byIdentity)
  const members = useMembersStore((s) => s.membersByServer)
  const audioInputId = useMediaDeviceStore((s) => s.audioInputId)
  const videoInputId = useMediaDeviceStore((s) => s.videoInputId)
  const setAnswered = dm.setAnswered
  const { localParticipant, remoteParticipants, activeSpeakerIds, connectionState } = useLiveKitRoom(room)
  const { connected: joined, connecting, status } = callConnection(connectionState, session.joining)
  const hasScreenCapture = supportsScreenCapture()
  const cameraUnavailable = useCameraUnavailableReason()
  const muted = self?.muted ?? !room?.localParticipant.isMicrophoneEnabled
  const deafened = self?.deafened ?? false
  const sharingCamera = self?.sharingCamera ?? false
  const sharingScreen = room?.localParticipant.isScreenShareEnabled ?? false

  useEffect(() => {
    if (!joined) return
    if (isDm && remoteParticipants.length > 0) setAnswered(true)
  }, [joined, remoteParticipants, isDm, setAnswered])

  const actions = useVoiceControlActions({
    room, selfState: self,
    audioInputId, videoInputId, hasScreenCapture, setError,
    patchVoiceState: async (patch) => {
      if (!self) return
      const next = { ...self, ...patch }
      if (partnerIdentity) {
        await reducers.updateDmVoiceState(partnerIdentity, next.muted, next.deafened, next.sharingScreen, next.sharingCamera)
      } else if (groupId !== null) {
        await reducers.updateGroupVoiceState(groupId, next.muted, next.deafened, next.sharingScreen, next.sharingCamera)
      } else if (channelId !== null) {
        await reducers.updateVoiceState(channelId, next.muted, next.deafened, next.sharingScreen, next.sharingCamera)
      }
    },
    onLeaveRoom: async () => {
      if (partnerIdentity) {
        const durationSeconds = getCallDurationSeconds(self?.joinedAt)
        await leaveLiveKitDmVoice(partnerIdentity, room)
        if (durationSeconds !== null) {
          await reducers.sendDirectMessage(partnerIdentity, encodeDmSystemMessage('call_ended', {
            durationSeconds, missed: !dm.answered,
          })).catch(() => undefined)
        }
      } else if (groupId !== null) {
        await leaveLiveKitGroupVoice(groupId, room)
      } else if (channelId !== null) {
        await leaveLiveKitVoice(channelId, room)
      }
    },
    leaveErrorMessage: 'Could not end call.',
  })

  const names = useMemo(() => {
    const all = [...Object.values(members).flat().flatMap((member) => member.user ? [member.user] : []), ...Object.values(users)]
    return {
      displayNameByIdentity: new Map(all.map((user) => [key(user.identity), user.displayName || user.username])),
      avatarByIdentity: new Map(all.map((user) => [key(user.identity), user.avatarUrl ?? null])),
    }
  }, [members, users])
  const tiles = useMemo(() => {
    const livekitParticipantByIdentity = new Map<string, LocalParticipant | RemoteParticipant>()
    for (const participant of [localParticipant, ...remoteParticipants]) {
      if (participant) livekitParticipantByIdentity.set(key(participant.identity), participant)
    }
    return buildVoiceMediaTiles({
      participants, selfIdentity, localParticipant, livekitParticipantByIdentity,
      normalizedActiveSpeakers: new Set(Array.from(activeSpeakerIds).map(key)), ...names,
    })
  }, [participants, selfIdentity, localParticipant, remoteParticipants, activeSpeakerIds, names])
  const duration = useOngoingCallDuration(self?.joinedAt ?? null, joined)
  return {
    active, channelId, groupId, partnerIdentity, room, joined, connecting, muted, deafened, sharingCamera, sharingScreen,
    cameraUnavailable, tiles, participants, duration, setError, error: session.error ?? (!active ? dm.error : null),
    ...callDetails(channel, partnerIdentity, names.displayNameByIdentity.get(key(partnerIdentity ?? '')),
      groupId !== null ? { id: groupId, label: groupLabels[groupId] ?? 'Group call' } : null),
    status: joined && isDm && !dm.answered ? 'Calling…' : status,
    ...actions,
  }
}

export type ActiveCall = ReturnType<typeof useActiveCall>
