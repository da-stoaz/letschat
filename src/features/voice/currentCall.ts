import type { Room } from 'livekit-client'
import { useConnectionStore } from '../../stores/connectionStore'
import { useDmVoiceSessionStore } from '../../stores/dmVoiceSessionStore'
import { useDmVoiceStore } from '../../stores/dmVoiceStore'
import { useGroupStore } from '../../stores/groupStore'
import { useVoiceSessionStore } from '../../stores/voiceSessionStore'
import { useVoiceStore } from '../../stores/voiceStore'
import type { DmVoiceParticipant, GroupVoiceParticipant, VoiceParticipant } from '../../types/domain'

type Participant = VoiceParticipant | DmVoiceParticipant | GroupVoiceParticipant
export const identityKey = (identity: string | null) => (identity ?? '').trim().toLowerCase()

/** The connected call and its presence rows, read once outside React; null while joining or idle. */
export function currentCall(): { room: Room; isDm: boolean; self: Participant | null; others: Set<string> } | null {
  const voice = useVoiceSessionStore.getState()
  const dm = useDmVoiceSessionStore.getState()
  const partner = dm.joinedPartnerIdentity
  const room = partner !== null ? dm.room : voice.room
  if (!room) return null

  let rows: Participant[] = []
  if (partner !== null) {
    // Every visible DM room includes us, so the partner alone picks the room.
    rows = Object.values(useDmVoiceStore.getState().participantsByRoom).flat()
      .filter((row) => identityKey(row.userA) === identityKey(partner) || identityKey(row.userB) === identityKey(partner))
  } else if (voice.joinedGroupId !== null) {
    rows = useGroupStore.getState().voiceByGroup[voice.joinedGroupId] ?? []
  } else if (voice.joinedChannelId !== null) {
    rows = useVoiceStore.getState().participantsByChannel[voice.joinedChannelId] ?? []
  }
  const me = identityKey(useConnectionStore.getState().identity)
  return {
    room,
    isDm: partner !== null,
    self: rows.find((row) => identityKey(row.userIdentity) === me) ?? null,
    others: new Set(rows.map((row) => identityKey(row.userIdentity)).filter((identity) => identity !== me)),
  }
}
