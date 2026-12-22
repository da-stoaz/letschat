#!/usr/bin/env bun
// Synthesizes every app sound in src/assets/sounds. They are original to
// LetsChat: no recordings or third-party samples. Edit CUES, then run
// `bun scripts/generate-sounds.ts`.
import { mkdirSync, writeFileSync } from 'fs'
import { join } from 'path'

const RATE = 22_050
const PEAK = 0.6

/** `at` and `decay` in seconds; `sustain` holds full level before the decay. */
type Note = { hz: number; at: number; decay: number; sustain?: number; gain?: number }

/** Soft mallet tones, evenly spaced. */
const run = (hz: number[], step: number, decay: number): Note[] =>
  hz.map((note, i) => ({ hz: note, at: i * step, decay: i === hz.length - 1 ? decay : decay * 0.6 }))

const CUES: Record<string, { seconds: number; notes: Note[]; peak?: number }> = {
  join: { seconds: 0.55, notes: run([523.25, 783.99], 0.09, 0.4) },
  leave: { seconds: 0.55, notes: run([783.99, 523.25], 0.09, 0.4) },
  mute: { seconds: 0.25, notes: run([493.88, 369.99], 0.06, 0.16) },
  unmute: { seconds: 0.25, notes: run([369.99, 493.88], 0.06, 0.16) },
  deafen: { seconds: 0.36, notes: run([440, 329.63, 246.94], 0.06, 0.22) },
  undeafen: { seconds: 0.36, notes: run([246.94, 329.63, 440], 0.06, 0.22) },
  'camera-on': { seconds: 0.3, notes: run([880, 1174.66], 0.05, 0.2) },
  'camera-off': { seconds: 0.3, notes: run([1174.66, 880], 0.05, 0.2) },
  'share-start': { seconds: 0.55, notes: run([587.33, 739.99, 880], 0.08, 0.35) },
  'share-stop': { seconds: 0.55, notes: run([880, 739.99, 587.33], 0.08, 0.35) },
  // The most frequent sound: one low, quiet tone.
  notification: { seconds: 0.45, notes: run([440], 0, 0.35), peak: 0.35 },
  // Loops. Both end in silence, so restarting is seamless; both stay under 5 s,
  // above which browsers list the element in the system's media controls.
  ring: {
    seconds: 2.8,
    notes: [0, 0.75].flatMap((bar) => run([659.26, 783.99, 987.77, 783.99], 0.13, 0.4).map((note) => ({ ...note, at: note.at + bar }))),
  },
  // Starts silent so it never talks over the `join` cue.
  ringback: {
    seconds: 3.6,
    notes: [392, 493.88].map((hz) => ({ hz, at: 0.8, sustain: 0.8, decay: 0.3, gain: 0.5 })),
  },
}

function render({ seconds, notes, peak: level = PEAK }: { seconds: number; notes: Note[]; peak?: number }): Float64Array {
  const out = new Float64Array(Math.round(seconds * RATE))
  for (const { hz, at, decay, sustain = 0, gain = 1 } of notes) {
    for (let i = Math.round(at * RATE); i < out.length; i++) {
      const t = i / RATE - at
      const attack = Math.min(1, t / 0.006)
      const release = t <= sustain ? 1 : Math.exp((-5 * (t - sustain)) / decay)
      const wave = Math.sin(2 * Math.PI * hz * t)
        + 0.18 * Math.sin(4 * Math.PI * hz * t) * Math.exp(-12 * t)
        + 0.08 * Math.sin(8 * Math.PI * hz * t) * Math.exp(-30 * t)
      out[i] += gain * attack * release * wave
    }
  }
  // Fade the last 10 ms to zero: a cut tail clicks.
  const fade = Math.round(0.01 * RATE)
  for (let i = 0; i < fade; i++) out[out.length - 1 - i] *= i / fade
  let peak = 0
  for (const sample of out) peak = Math.max(peak, Math.abs(sample))
  return out.map((sample) => (sample / peak) * level)
}

/** 16-bit mono PCM: the one format every webview decodes, WebKitGTK included. */
function wav(samples: Float64Array): Buffer {
  const buffer = Buffer.alloc(44 + samples.length * 2)
  buffer.write('RIFF', 0)
  buffer.writeUInt32LE(36 + samples.length * 2, 4)
  buffer.write('WAVEfmt ', 8)
  buffer.writeUInt32LE(16, 16)
  buffer.writeUInt16LE(1, 20)
  buffer.writeUInt16LE(1, 22)
  buffer.writeUInt32LE(RATE, 24)
  buffer.writeUInt32LE(RATE * 2, 28)
  buffer.writeUInt16LE(2, 32)
  buffer.writeUInt16LE(16, 34)
  buffer.write('data', 36)
  buffer.writeUInt32LE(samples.length * 2, 40)
  samples.forEach((sample, i) => buffer.writeInt16LE(Math.round(sample * 32_767), 44 + i * 2))
  return buffer
}

const directory = join(import.meta.dirname, '../src/assets/sounds')
mkdirSync(directory, { recursive: true })
for (const [cue, spec] of Object.entries(CUES)) writeFileSync(join(directory, `${cue}.wav`), wav(render(spec)))
