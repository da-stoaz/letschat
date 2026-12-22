import type { Room } from 'livekit-client'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useConnectionStore } from '../stores/connectionStore'
import { useUiStore } from '../stores/uiStore'
import { useVoiceSessionStore } from '../stores/voiceSessionStore'
import { useVoiceStore } from '../stores/voiceStore'
import type { VoiceParticipant } from '../types/domain'

const audio = vi.hoisted(() => {
  const played: { src: string; loop: boolean; volume: number }[] = []
  const pause = vi.fn()
  class FakeAudio {
    loop = false
    volume = 1
    currentTime = 0
    src: string
    constructor(src: string) { this.src = src }
    pause = pause
    async play() { played.push({ src: this.src, loop: this.loop, volume: this.volume }) }
  }
  vi.stubGlobal('Audio', FakeAudio)
  return { played, pause }
})

import { CUES, loopSound, playSound } from './sounds'

const defaults = useUiStore.getState().soundSettings
const names = () => audio.played.map(({ src }) => /([\w-]+)\.wav/.exec(src)?.[1])

beforeEach(() => {
  audio.played.length = 0
  audio.pause.mockClear()
  useUiStore.setState({ soundSettings: defaults })
  useVoiceSessionStore.getState().reset()
})

describe('sounds', () => {
  it.each(CUES)('has a file for %s, never inlined past the media CSP', (cue) => {
    playSound(cue)
    expect(names()).toEqual([cue])
    expect(audio.played[0].src).not.toMatch(/^data:/)
  })

  it('follows the master switch, the group switches and the volume', () => {
    useUiStore.setState({ soundSettings: { ...defaults, volume: 20, groups: { controls: false } } })
    playSound('mute')
    playSound('join')
    expect(names()).toEqual(['join'])
    expect(audio.played[0].volume).toBe(0.2)
    useUiStore.setState({ soundSettings: { ...defaults, enabled: false } })
    playSound('join')
    loopSound('ring')()
    expect(names()).toEqual(['join'])
    expect(audio.pause).not.toHaveBeenCalled()
  })

  it('plays only your own controls while deafened', () => {
    useConnectionStore.setState({ identity: 'Me' })
    useVoiceStore.setState({ participantsByChannel: { 1: [{ userIdentity: 'me', deafened: true } as VoiceParticipant] } })
    useVoiceSessionStore.setState({ room: {} as Room, joinedChannelId: 1 })
    playSound('notification')
    playSound('join')
    playSound('undeafen')
    expect(names()).toEqual(['undeafen'])
  })

  it('loops until stopped', () => {
    const stop = loopSound('ring')
    expect(audio.played[0].loop).toBe(true)
    stop()
    expect(audio.pause).toHaveBeenCalledOnce()
  })
})
