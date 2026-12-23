import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { CameraIcon, CameraOffIcon, MicIcon, PlayIcon, SquareIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { listLivekitDevices } from '../../lib/livekit'
import { previewSound, type SoundCue } from '../../lib/sounds'
import { useMediaDeviceStore } from '../../stores/mediaDeviceStore'
import { useUiStore, type SoundGroup } from '../../stores/uiStore'
import { NoiseFilterSettings } from '../voice/components/NoiseFilterSettings'
import { MasterVolumeControl, VolumeSlider } from '../voice/components/CallVolumeMixer'
import { DeviceSelect } from '../voice/components/DeviceSelect'
import { useActiveCall } from '../voice/hooks/useActiveCall'
import { switchCallDevice, type DeviceKind } from '../voice/switchCallDevice'

type Devices = Record<DeviceKind, { deviceId: string; label: string }[]>
const KINDS: DeviceKind[] = ['audioinput', 'audiooutput', 'videoinput']
const LABELS: Record<DeviceKind, string> = { audioinput: 'Microphone', audiooutput: 'Speaker', videoinput: 'Camera' }

/** `exact` for a chosen device; the system default otherwise. */
function constraint(deviceId: string | null): MediaTrackConstraints | true {
  return deviceId && deviceId !== 'default' ? { deviceId: { exact: deviceId } } : true
}

function mediaError(error: unknown, what: string): string {
  if (error instanceof DOMException && error.name === 'NotAllowedError') return `Allow ${what} access to test it.`
  if (error instanceof DOMException && error.name === 'NotFoundError') return `No ${what} found.`
  return `Couldn’t open the ${what}.`
}

/** Live input level of the chosen microphone, while mounted. */
function MicLevel({ deviceId, onOpened }: { deviceId: string | null; onOpened: () => void }) {
  const bar = useRef<HTMLDivElement>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let stopped = false
    let frame = 0
    let stream: MediaStream | null = null
    let context: AudioContext | null = null
    navigator.mediaDevices.getUserMedia({ audio: constraint(deviceId) }).then((opened) => {
      if (stopped) {
        opened.getTracks().forEach((track) => track.stop())
        return
      }
      stream = opened
      onOpened()
      context = new AudioContext()
      const analyser = context.createAnalyser()
      analyser.fftSize = 512
      context.createMediaStreamSource(opened).connect(analyser)
      const samples = new Float32Array(analyser.fftSize)
      // Writes the bar directly: a re-render per animation frame is wasted work.
      // RMS on a -60…0 dB scale, so quiet rooms still move and speech fills it.
      const draw = () => {
        analyser.getFloatTimeDomainData(samples)
        let sum = 0
        for (const sample of samples) sum += sample * sample
        const db = 20 * Math.log10(Math.sqrt(sum / samples.length) || 1e-6)
        if (bar.current) bar.current.style.width = `${Math.max(0, Math.min(100, ((db + 60) / 60) * 100))}%`
        frame = requestAnimationFrame(draw)
      }
      draw()
    }, (cause: unknown) => {
      if (!stopped) setError(mediaError(cause, 'microphone'))
    })
    return () => {
      stopped = true
      cancelAnimationFrame(frame)
      stream?.getTracks().forEach((track) => track.stop())
      void context?.close()
    }
  }, [deviceId, onOpened])

  if (error) return <p role="alert" className="text-xs text-destructive">{error}</p>
  return (
    <div className="space-y-1">
      {/* Redrawn every frame, so purely visual; the hint below says what it shows. */}
      <div className="h-2 overflow-hidden rounded-full bg-muted" aria-hidden="true">
        <div ref={bar} className="h-full w-0 rounded-full bg-emerald-400 transition-[width] duration-75" />
      </div>
      <p className="text-xs text-muted-foreground">Speak to see the level move.</p>
    </div>
  )
}

/** Mirrored preview of the chosen camera, while mounted. */
function CameraPreview({ deviceId, onOpened }: { deviceId: string | null; onOpened: () => void }) {
  const video = useRef<HTMLVideoElement>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let stopped = false
    let stream: MediaStream | null = null
    navigator.mediaDevices.getUserMedia({ video: constraint(deviceId) }).then((opened) => {
      if (stopped) {
        opened.getTracks().forEach((track) => track.stop())
        return
      }
      stream = opened
      onOpened()
      if (video.current) video.current.srcObject = opened
    }, (cause: unknown) => {
      if (!stopped) setError(mediaError(cause, 'camera'))
    })
    return () => {
      stopped = true
      stream?.getTracks().forEach((track) => track.stop())
    }
  }, [deviceId, onOpened])

  if (error) return <p role="alert" className="text-xs text-destructive">{error}</p>
  return <video ref={video} autoPlay muted playsInline className="aspect-video w-full max-w-lg -scale-x-100 rounded-lg bg-black object-cover" />
}

function DeviceRow({ kind, devices, selected, disabled, onSelect, children }: {
  kind: DeviceKind
  devices: Devices[DeviceKind]
  selected: string | null
  disabled: boolean
  onSelect: (deviceId: string) => void
  children?: React.ReactNode
}) {
  const id = useId()
  const canChooseOutput = typeof HTMLMediaElement !== 'undefined' && typeof HTMLMediaElement.prototype.setSinkId === 'function'
  return (
    <div className="space-y-2 px-3 py-3">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <Label htmlFor={id}>{LABELS[kind]}</Label>
        {kind === 'audiooutput' && !canChooseOutput ? (
          <span className="text-sm text-muted-foreground">Follows your system’s output device</span>
        ) : (
          <DeviceSelect id={id} className="sm:w-72" devices={devices} value={selected} disabled={disabled} onChange={onSelect} />
        )}
      </div>
      {children}
    </div>
  )
}

const SOUND_ROWS: { group: SoundGroup; label: string; example: SoundCue }[] = [
  { group: 'presence', label: 'People joining and leaving', example: 'join' },
  { group: 'controls', label: 'Mic, deafen, camera and screen share', example: 'unmute' },
  { group: 'ringing', label: 'Calls ringing', example: 'ring' },
  { group: 'notifications', label: 'Notifications', example: 'notification' },
]

function SoundSettings() {
  const id = useId()
  const { enabled, volume, groups } = useUiStore((s) => s.soundSettings)
  const setSoundSettings = useUiStore((s) => s.setSoundSettings)
  return (
    <section className="space-y-2">
      <h2 className="text-sm font-medium">Sounds</h2>
      <div className="divide-y divide-border/70 rounded-lg border border-border/70">
        <div className="flex min-h-11 items-center justify-between gap-3 px-3 py-2">
          <Label htmlFor={id}>Play sounds</Label>
          <Switch id={id} checked={enabled} onCheckedChange={(checked) => setSoundSettings({ enabled: checked })} />
        </div>
        {enabled ? (
          <>
            <div className="p-3">
              <VolumeSlider label="Sound volume" value={volume} max={100} onChange={(value) => setSoundSettings({ volume: value })} />
            </div>
            {SOUND_ROWS.map(({ group, label, example }) => (
              <div key={group} className="flex min-h-11 items-center gap-3 px-3 py-2">
                <Label htmlFor={`${id}-${group}`} className="min-w-0 flex-1">{label}</Label>
                <Button type="button" variant="ghost" size="icon-sm" aria-label={`Play example: ${label}`} onClick={() => previewSound(example)}>
                  <PlayIcon />
                </Button>
                <Switch id={`${id}-${group}`} checked={groups[group] ?? true}
                  onCheckedChange={(checked) => setSoundSettings({ groups: { ...groups, [group]: checked } })} />
              </div>
            ))}
          </>
        ) : null}
      </div>
    </section>
  )
}

export function AudioTab() {
  const call = useActiveCall()
  const preferences = useMediaDeviceStore()
  const [devices, setDevices] = useState<Devices>({ audioinput: [], audiooutput: [], videoinput: [] })
  const [testingMic, setTestingMic] = useState(false)
  const [previewingCamera, setPreviewingCamera] = useState(false)
  const [switching, setSwitching] = useState(false)
  // Device names appear only once access is granted, so a test that opens a
  // device also refreshes the lists.
  const [listVersion, setListVersion] = useState(0)
  const refreshLists = useCallback(() => setListVersion((version) => version + 1), [])

  useEffect(() => {
    let cancelled = false
    const load = () => void Promise.all(KINDS.map((kind) => listLivekitDevices(kind, false))).then(([audioinput, audiooutput, videoinput]) => {
      if (!cancelled) setDevices({ audioinput, audiooutput, videoinput })
    })
    load()
    navigator.mediaDevices?.addEventListener?.('devicechange', load)
    return () => {
      cancelled = true
      navigator.mediaDevices?.removeEventListener?.('devicechange', load)
    }
  }, [listVersion])

  const select = async (kind: DeviceKind, deviceId: string) => {
    setSwitching(true)
    try { await switchCallDevice(call, kind, deviceId) } finally { setSwitching(false) }
  }
  const selected = { audioinput: preferences.audioInputId, audiooutput: preferences.audioOutputId, videoinput: preferences.videoInputId }

  return (
    <div className="space-y-6">
      <section className="space-y-2">
        <h2 className="text-sm font-medium">Devices</h2>
        <div className="divide-y divide-border/70 rounded-lg border border-border/70">
          <DeviceRow kind="audioinput" devices={devices.audioinput} selected={selected.audioinput} disabled={switching} onSelect={(id) => void select('audioinput', id)}>
            <Button type="button" variant="outline" size="sm" aria-pressed={testingMic} onClick={() => setTestingMic((on) => !on)}>
              {testingMic ? <SquareIcon /> : <MicIcon />}{testingMic ? 'Stop test' : 'Test microphone'}
            </Button>
            {testingMic ? <MicLevel deviceId={selected.audioinput} onOpened={refreshLists} /> : null}
          </DeviceRow>
          <DeviceRow kind="audiooutput" devices={devices.audiooutput} selected={selected.audiooutput} disabled={switching} onSelect={(id) => void select('audiooutput', id)} />
          <DeviceRow kind="videoinput" devices={devices.videoinput} selected={selected.videoinput} disabled={switching} onSelect={(id) => void select('videoinput', id)}>
            <Button type="button" variant="outline" size="sm" aria-pressed={previewingCamera} onClick={() => setPreviewingCamera((on) => !on)}>
              {previewingCamera ? <CameraOffIcon /> : <CameraIcon />}{previewingCamera ? 'Stop preview' : 'Preview camera'}
            </Button>
            {previewingCamera ? <CameraPreview deviceId={selected.videoinput} onOpened={refreshLists} /> : null}
          </DeviceRow>
        </div>
        <p className="text-xs text-muted-foreground">
          {call.room ? 'Changes switch your current call too.' : 'Used for your next call.'}
        </p>
      </section>

      <section className="space-y-2">
        <h2 className="text-sm font-medium">Call audio</h2>
        <div className="space-y-4 rounded-lg border border-border/70 p-3">
          <MasterVolumeControl />
          <div className="border-t border-border/70 pt-3"><NoiseFilterSettings /></div>
        </div>
      </section>

      <SoundSettings />
    </div>
  )
}
