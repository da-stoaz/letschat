import { DisconnectReason, type Room } from 'livekit-client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const sound = vi.hoisted(() => ({ play: vi.fn(), stop: vi.fn(), loop: vi.fn() }))
vi.mock('../../lib/sounds', () => ({ playSound: sound.play, loopSound: sound.loop }))

import { useConnectionStore } from '../../stores/connectionStore'
import { useDmVoiceSessionStore } from '../../stores/dmVoiceSessionStore'
import { useDmVoiceStore } from '../../stores/dmVoiceStore'
import { useVoiceSessionStore } from '../../stores/voiceSessionStore'
import { useVoiceStore } from '../../stores/voiceStore'
import type { DmVoiceParticipant, VoiceParticipant } from '../../types/domain'
import { RING_MS, startCallSounds } from './callSounds'

function fakeRoom() {
  const listeners = new Map<string, (...args: unknown[]) => void>()
  const room = {
    state: 'connected',
    on: (event: string, listener: (...args: unknown[]) => void) => listeners.set(event, listener),
    off: (event: string) => listeners.delete(event),
  }
  const emit = (event: string, source = 'screen_share') => listeners.get(event)?.({ source })
  const disconnected = (identity: string, reason?: DisconnectReason) => listeners.get('participantDisconnected')?.({ identity }, reason)
  return { room: room as unknown as Room, raw: room, emit, disconnected }
}
const inChannel = (...people: string[]) => useVoiceStore.setState({
  participantsByChannel: { 1: people.map((userIdentity) => ({ userIdentity }) as VoiceParticipant) },
})
const inDm = (...people: string[]) => useDmVoiceStore.setState({
  participantsByRoom: { 'bo:me': people.map((userIdentity) => ({ userIdentity, userA: 'bo', userB: 'me' }) as DmVoiceParticipant) },
})
const cues = () => sound.play.mock.calls.map(([cue]) => cue)

let stop: () => void
beforeEach(() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  sound.loop.mockReturnValue(sound.stop)
  useConnectionStore.setState({ identity: 'me' })
  useVoiceSessionStore.getState().reset()
  useDmVoiceSessionStore.getState().reset()
  useVoiceStore.setState({ participantsByChannel: {} })
  useDmVoiceStore.setState({ participantsByRoom: {} })
  stop = startCallSounds()
})
afterEach(() => { stop(); vi.useRealTimers() })

describe('call sounds', () => {
  it('announces your own join once connected, not the people already there', () => {
    inChannel('me', 'bo', 'cy')
    useVoiceSessionStore.setState({ joinedChannelId: 1, joining: true })
    expect(cues()).toEqual([])
    useVoiceSessionStore.setState({ room: fakeRoom().room, joining: false })
    expect(cues()).toEqual(['join'])
    useVoiceSessionStore.getState().reset()
    expect(cues()).toEqual(['join', 'leave'])
  })

  it('says nothing for a join that failed or a call you are not in', () => {
    useVoiceSessionStore.setState({ joinedChannelId: 1, joining: true })
    useVoiceSessionStore.getState().reset()
    inChannel('bo')
    vi.runAllTimers()
    expect(cues()).toEqual([])
  })

  it('plays others joining and leaving, but not a presence flap', () => {
    inChannel('me')
    useVoiceSessionStore.setState({ joinedChannelId: 1, room: fakeRoom().room })
    inChannel('me', 'bo')
    expect(cues()).toEqual(['join', 'join'])
    inChannel('me')
    vi.advanceTimersByTime(1_500)
    inChannel('me', 'bo')
    vi.runAllTimers()
    expect(cues()).toEqual(['join', 'join'])
    inChannel('me')
    vi.runAllTimers()
    expect(cues()).toEqual(['join', 'join', 'leave'])
  })

  it('plays every deliberate hang-up at once, however quickly they come back', () => {
    const { room, disconnected } = fakeRoom()
    inChannel('me', 'bo')
    useVoiceSessionStore.setState({ joinedChannelId: 1, room })
    // LiveKit first, then the presence row; then the other way round.
    disconnected('Bo', DisconnectReason.CLIENT_INITIATED)
    expect(cues()).toEqual(['join', 'leave'])
    inChannel('me')
    inChannel('me', 'bo')
    expect(cues()).toEqual(['join', 'leave', 'join'])
    inChannel('me')
    disconnected('bo', DisconnectReason.CLIENT_INITIATED)
    inChannel('me', 'bo')
    vi.runAllTimers()
    expect(cues()).toEqual(['join', 'leave', 'join', 'leave', 'join'])
  })

  it('still waits when the connection was lost instead', () => {
    const { room, disconnected } = fakeRoom()
    inChannel('me', 'bo')
    useVoiceSessionStore.setState({ joinedChannelId: 1, room })
    disconnected('bo', DisconnectReason.DUPLICATE_IDENTITY)
    disconnected('bo')
    inChannel('me')
    inChannel('me', 'bo')
    vi.runAllTimers()
    expect(cues()).toEqual(['join'])
  })

  it('drops a pending departure when you leave yourself', () => {
    inChannel('me', 'bo')
    useVoiceSessionStore.setState({ joinedChannelId: 1, room: fakeRoom().room })
    inChannel('me')
    useVoiceSessionStore.getState().reset()
    vi.runAllTimers()
    expect(cues()).toEqual(['join', 'leave'])
  })

  it('plays screen share changes, but not republishing on reconnect or hang-up', () => {
    const { room, raw, emit } = fakeRoom()
    useVoiceSessionStore.setState({ joinedChannelId: 1, room })
    emit('localTrackPublished', 'microphone')
    emit('localTrackPublished')
    raw.state = 'reconnecting'
    emit('localTrackUnpublished')
    emit('localTrackPublished')
    raw.state = 'connected'
    emit('localTrackUnpublished')
    expect(cues()).toEqual(['join', 'share-start', 'share-stop'])
    emit('localTrackPublished')
    useVoiceSessionStore.getState().reset()
    emit('localTrackUnpublished')
    expect(cues().slice(3)).toEqual(['share-start', 'leave'])
  })

  it('rings back until the other person answers, and never again in that call', () => {
    inDm('me')
    useDmVoiceSessionStore.setState({ joinedPartnerIdentity: 'bo', room: fakeRoom().room })
    expect(sound.loop).toHaveBeenCalledExactlyOnceWith('ringback')
    inDm('me', 'bo')
    expect(sound.stop).toHaveBeenCalledOnce()
    inDm('me')
    vi.runAllTimers()
    expect(sound.loop).toHaveBeenCalledOnce()
  })

  it('does not ring back when answering, and gives up when their ring does', () => {
    inDm('bo', 'me')
    useDmVoiceSessionStore.setState({ joinedPartnerIdentity: 'bo', room: fakeRoom().room })
    expect(sound.loop).not.toHaveBeenCalled()
    useDmVoiceSessionStore.getState().reset()
    inDm('me')
    useDmVoiceSessionStore.setState({ joinedPartnerIdentity: 'bo', room: fakeRoom().room })
    vi.advanceTimersByTime(RING_MS)
    expect(sound.stop).toHaveBeenCalledOnce()
    inDm('me')
    expect(sound.loop).toHaveBeenCalledOnce()
  })
})
