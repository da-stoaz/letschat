import { currentCall } from '../features/voice/currentCall'
import { useMediaDeviceStore } from '../stores/mediaDeviceStore'
import { useUiStore, type SoundGroup } from '../stores/uiStore'

const CUE_GROUPS = {
  join: 'presence',
  leave: 'presence',
  mute: 'controls',
  unmute: 'controls',
  deafen: 'controls',
  undeafen: 'controls',
  'camera-on': 'controls',
  'camera-off': 'controls',
  'share-start': 'controls',
  'share-stop': 'controls',
  ring: 'ringing',
  ringback: 'ringing',
  notification: 'notifications',
} as const satisfies Record<string, SoundGroup>

export type SoundCue = keyof typeof CUE_GROUPS
export const CUES = Object.keys(CUE_GROUPS) as SoundCue[]

// `no-inline`: Vite would turn small files into data: URLs, which the desktop
// and web content security policies block for media.
const urls = import.meta.glob<string>('../assets/sounds/*.wav', { eager: true, query: '?url&no-inline', import: 'default' })
const elements = new Map<SoundCue, HTMLAudioElement>()

function isAllowed(cue: SoundCue): boolean {
  const { enabled, groups } = useUiStore.getState().soundSettings
  const group = CUE_GROUPS[cue]
  // Saved settings may predate a group; a missing one is on.
  if (!enabled || !(groups[group] ?? true)) return false
  // Deafened means silence, except for feedback on your own controls.
  return group === 'controls' || !currentCall()?.self?.deafened
}

function start(cue: SoundCue, loop: boolean): HTMLAudioElement | null {
  if (typeof Audio === 'undefined') return null
  let element = elements.get(cue)
  if (!element) {
    element = new Audio(urls[`../assets/sounds/${cue}.wav`])
    elements.set(cue, element)
  }
  const audio = element
  // WebKit without setSinkId plays call audio on the system default too, so both stay together.
  const sink = useMediaDeviceStore.getState().audioOutputId ?? ''
  if (typeof audio.setSinkId === 'function' && audio.sinkId !== sink) {
    // The saved device may be unplugged; the system default is still audible.
    void audio.setSinkId(sink).catch(() => audio.setSinkId('')).catch(() => undefined)
  }
  audio.loop = loop
  audio.volume = useUiStore.getState().soundSettings.volume / 100
  audio.currentTime = 0
  // Rejects before the first click on a web page, or when stopped right away.
  void audio.play().catch(() => undefined)
  return audio
}

export function playSound(cue: SoundCue): void {
  if (isAllowed(cue)) start(cue, false)
}

/** Repeats until the returned function is called. */
export function loopSound(cue: SoundCue): () => void {
  const audio = isAllowed(cue) ? start(cue, true) : null
  return () => audio?.pause()
}

/** For Settings: plays regardless of the switches, at the chosen volume. */
export function previewSound(cue: SoundCue): void {
  start(cue, false)
}
