import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Room } from 'livekit-client'
import { useVoiceSessionStore } from '../stores/voiceSessionStore'
import { useDmVoiceSessionStore } from '../stores/dmVoiceSessionStore'
import { useServerConfigStore } from '../stores/serverConfigStore'
import { useVoiceStore } from '../stores/voiceStore'
import { useGroupStore } from '../stores/groupStore'
import { reducers } from './spacetimedb'

const mocks = vi.hoisted(() => ({
  identity: 'identity-abc' as string | null,
  desktop: false,
  order: [] as string[],
  rooms: [] as Room[],
  joinVoice: vi.fn<(id: number) => Promise<void>>(async () => {}),
  leaveVoice: vi.fn<(id: number) => Promise<void>>(async () => {}),
  joinDm: vi.fn<(id: string) => Promise<void>>(async () => {}),
  leaveDm: vi.fn<(id: string) => Promise<void>>(async () => {}),
  joinGroup: vi.fn<(id: number) => Promise<void>>(async () => {}),
  leaveGroup: vi.fn<(id: number) => Promise<void>>(async () => {}),
  token: vi.fn<(room: string) => Promise<string>>(async () => 'livekit-token'),
  connect: vi.fn(async () => {}),
  toastError: vi.fn(),
  toastDismiss: vi.fn(),
}))

vi.mock('./spacetimedb', () => ({
  reducers: {
    joinVoiceChannel: (id: number) => { mocks.order.push(`join:${id}`); return mocks.joinVoice(id) },
    leaveVoiceChannel: (id: number) => { mocks.order.push(`leave:${id}`); return mocks.leaveVoice(id) },
    updateVoiceState: vi.fn(async () => {}),
    joinDmVoice: (id: string) => { mocks.order.push(`join:dm:${id}`); return mocks.joinDm(id) },
    leaveDmVoice: (id: string) => { mocks.order.push(`leave:dm:${id}`); return mocks.leaveDm(id) },
    updateDmVoiceState: vi.fn(async () => {}),
    joinGroupVoice: (id: number) => { mocks.order.push(`join:group:${id}`); return mocks.joinGroup(id) },
    leaveGroupVoice: (id: number) => { mocks.order.push(`leave:group:${id}`); return mocks.leaveGroup(id) },
    updateGroupVoiceState: vi.fn(async () => {}),
  },
}))
vi.mock('./tauri', () => ({
  isDesktopTauriRuntime: () => mocks.desktop,
  tauriCommands: {
    getLivekitUrl: async () => 'ws://127.0.0.1:7880',
    generateLivekitToken: (room: string) => { mocks.order.push(`token:${room}`); return mocks.token(room) },
  },
}))
vi.mock('../stores/connectionStore', () => ({
  useConnectionStore: { getState: () => ({ identity: mocks.identity }) },
}))
vi.mock('sonner', () => ({ toast: { error: mocks.toastError, dismiss: mocks.toastDismiss } }))
vi.mock('livekit-client', () => {
  class FakeRoom {
    state = 'disconnected'
    localParticipant = {
      isMicrophoneEnabled: false,
      isScreenShareEnabled: false,
      isCameraEnabled: false,
      getTrackPublication: () => undefined,
      trackPublications: new Map([['mic', { track: { stop: vi.fn(() => mocks.order.push('stopCapture')) } }]]),
      setMicrophoneEnabled: vi.fn(async (enabled: boolean) => { this.localParticipant.isMicrophoneEnabled = enabled }),
      setCameraEnabled: vi.fn(async () => {}),
    }
    remoteParticipants = new Map([['remote', {
      audioTrackPublications: new Map([['audio', { audioTrack: {
        detach: vi.fn(() => [{ pause: vi.fn(), srcObject: null }]),
      } }]]),
    }]])
    constructor() { mocks.rooms.push(this as unknown as Room) }
    async connect() {
      mocks.order.push('connect')
      await mocks.connect()
      this.state = 'connected'
    }
    disconnect = vi.fn(async () => { this.state = 'disconnected'; mocks.order.push('disconnect') })
    switchActiveDevice = vi.fn(async () => true)
    on() { return this }
    off() { return this }
  }
  return {
    Room: FakeRoom,
    ConnectionState: { Connected: 'connected', Connecting: 'connecting', Disconnected: 'disconnected' },
    Track: { Source: { Camera: 'camera', ScreenShare: 'screen_share', Microphone: 'microphone' } },
  }
})

const {
  joinLiveKitVoice, joinLiveKitDmVoice, leaveLiveKitVoice, leaveLiveKitDmVoice,
  joinLiveKitGroupVoice, leaveLiveKitGroupVoice, endCallForLostGroup,
  resetCallSessions, retryCallCleanup,
  setLocalCameraEnabled, isCallCancelled, getCaptureErrorMessage, getScreenShareErrorMessage, privacySettingsDevice,
  prepareCallReload, reassertCallPresence, restoreCallAfterReload,
} = await import('./livekit')

function deferred<T = void>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

beforeEach(async () => {
  resetCallSessions()
  await retryCallCleanup()
  vi.resetAllMocks()
  vi.unstubAllGlobals()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  mocks.identity = 'identity-abc'
  mocks.desktop = false
  mocks.order.length = 0
  mocks.rooms.length = 0
  mocks.token.mockResolvedValue('livekit-token')
})

describe('call reload recovery', () => {
  beforeEach(() => {
    const memory = new Map<string, string>()
    vi.stubGlobal('sessionStorage', {
      getItem: (key: string) => memory.get(key) ?? null,
      setItem: (key: string, value: string) => memory.set(key, value),
      removeItem: (key: string) => memory.delete(key),
    })
    vi.spyOn(performance, 'getEntriesByType').mockReturnValue([{ type: 'reload' } as PerformanceNavigationTiming])
    useServerConfigStore.setState({ config: {
      authServiceUrl: 'https://auth.example.test', spacetimedbDatabase: 'letschat',
      spacetimedbUri: 'wss://db.example.test', livekitUrl: 'wss://rtc.example.test',
    } })
  })
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

  it.each(['channel', 'dm'] as const)('rejoins a %s call once with fresh presence and token after reload', async kind => {
    const old = await (kind === 'channel' ? joinLiveKitVoice(42) : joinLiveKitDmVoice('partner'))
    mocks.order.length = 0
    prepareCallReload()
    prepareCallReload() // beforeunload and pagehide must retain the same snapshot.
    expect(old.disconnect).toHaveBeenCalled()
    expect(mocks.leaveVoice).not.toHaveBeenCalled()
    expect(mocks.leaveDm).not.toHaveBeenCalled()
    await Promise.all([restoreCallAfterReload(), restoreCallAfterReload()])
    expect(mocks.rooms).toHaveLength(2)
    const session = kind === 'channel' ? useVoiceSessionStore.getState() : useDmVoiceSessionStore.getState()
    expect(session.room).toBe(mocks.rooms[1])
    expect(mocks.order.filter(step => step.startsWith('join:'))).toHaveLength(1)
    expect(mocks.order.indexOf('connect')).toBeGreaterThan(mocks.order.findIndex(step => step.startsWith('token:')))
    expect(session.room!.localParticipant.setMicrophoneEnabled).not.toHaveBeenCalled()
  })

  it('keeps a muted/deafened call muted without requesting microphone permission', async () => {
    const old = await joinLiveKitVoice(42)
    useVoiceStore.setState({ participantsByChannel: { 42: [{ userIdentity: mocks.identity!, deafened: true } as never] } })
    Object.defineProperty(old.localParticipant, 'isMicrophoneEnabled', { configurable: true, writable: true, value: false })
    prepareCallReload()
    const getUserMedia = vi.fn()
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } })
    await restoreCallAfterReload()
    expect(getUserMedia).not.toHaveBeenCalled()
    expect(mocks.rooms[1].localParticipant.setMicrophoneEnabled).not.toHaveBeenCalled()
    expect(reducers.updateVoiceState).toHaveBeenLastCalledWith(42, true, true, false, false)
    useVoiceStore.setState({ participantsByChannel: {} })
  })

  it('restores an enabled microphone without restoring camera or screen capture', async () => {
    const old = await joinLiveKitVoice(42)
    Object.defineProperty(old.localParticipant, 'isMicrophoneEnabled', { configurable: true, writable: true, value: true })
    prepareCallReload()
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: vi.fn(async () => ({ getTracks: () => [{ stop() {} }] })) } })
    await restoreCallAfterReload()
    expect(mocks.rooms[1].localParticipant.setMicrophoneEnabled).toHaveBeenCalledWith(true)
    expect(mocks.rooms[1].localParticipant.setCameraEnabled).not.toHaveBeenCalled()
  })

  it.each(['account', 'host', 'database', 'navigation', 'signout'] as const)('does not restore after %s changes', async change => {
    await joinLiveKitVoice(42)
    prepareCallReload()
    if (change === 'account') mocks.identity = 'another-account'
    if (change === 'host') useServerConfigStore.setState(s => ({ config: { ...s.config!, authServiceUrl: 'https://other.test' } }))
    if (change === 'database') useServerConfigStore.setState(s => ({ config: { ...s.config!, spacetimedbDatabase: 'other' } }))
    if (change === 'navigation') vi.mocked(performance.getEntriesByType).mockReturnValue([{ type: 'navigate' } as PerformanceNavigationTiming])
    if (change === 'signout') resetCallSessions()
    await restoreCallAfterReload()
    expect(mocks.rooms).toHaveLength(1)
  })

  it('does not replace a new user-selected call with the saved call', async () => {
    await joinLiveKitVoice(42)
    prepareCallReload()
    const current = await joinLiveKitDmVoice('partner')
    await restoreCallAfterReload()
    expect(mocks.rooms).toHaveLength(2)
    expect(useDmVoiceSessionStore.getState().room).toBe(current)
  })

  it('clears a denied restore and reports it without retrying or leaving another session', async () => {
    await joinLiveKitVoice(42)
    prepareCallReload()
    mocks.joinVoice.mockRejectedValueOnce(new Error('channel is moderator-only'))
    await restoreCallAfterReload()
    await restoreCallAfterReload()
    expect(mocks.joinVoice).toHaveBeenCalledTimes(2)
    expect(mocks.leaveVoice).not.toHaveBeenCalled()
    expect(mocks.toastError).toHaveBeenCalledWith(expect.stringContaining('Could not rejoin'))
  })
})

describe('call ownership and recovery', () => {
  it.each(['channel', 'dm'] as const)('retains the %s ICE failure after cleaning up the failed join', async kind => {
    const cause = new Error('could not establish pc connection')
    mocks.connect.mockRejectedValue(cause)
    const error = await (kind === 'channel' ? joinLiveKitVoice(42) : joinLiveKitDmVoice('partner')).catch(error => error)
    expect(error.cause).toBe(cause)
    expect(error.message).toContain('ICE failed')
    expect(error.message).not.toMatch(/7881|7882/)
    const session = kind === 'channel' ? useVoiceSessionStore.getState() : useDmVoiceSessionStore.getState()
    expect(session).toMatchObject({ room: null, joining: false, error: error.message })
    expect(kind === 'channel' ? mocks.leaveVoice : mocks.leaveDm).toHaveBeenCalledOnce()
  })

  it('claims presence before minting the authorized token for channel and DM calls', async () => {
    await joinLiveKitVoice(42)
    expect(mocks.order.slice(0, 3)).toEqual(['join:42', 'token:42', 'connect'])
    await joinLiveKitDmVoice('partner')
    expect(mocks.order.indexOf('token:dm:identity-abc:partner')).toBeGreaterThan(mocks.order.indexOf('join:dm:partner'))
  })

  it('runs a group call in the voice session: presence first, then the group: room token', async () => {
    const channel = await joinLiveKitVoice(42)
    const group = await joinLiveKitGroupVoice(7)
    expect(channel.disconnect).toHaveBeenCalled()
    expect(mocks.order.indexOf('token:group:7')).toBeGreaterThan(mocks.order.indexOf('join:group:7'))
    expect(useVoiceSessionStore.getState()).toMatchObject({ room: group, joinedGroupId: 7, joinedChannelId: null, joining: false })
    await leaveLiveKitGroupVoice(7, group)
    expect(mocks.leaveGroup).toHaveBeenCalledWith(7)
    expect(useVoiceSessionStore.getState()).toMatchObject({ room: null, joinedGroupId: null })
  })

  it('reports the call only once the join is done, because others see it from then on', async () => {
    const permission = deferred<MediaStream>()
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: vi.fn(() => permission.promise) } })
    const joining = joinLiveKitVoice(42)
    await vi.waitFor(() => expect(mocks.order).toContain('connect'))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(reducers.updateVoiceState).not.toHaveBeenCalled()
    permission.resolve({ getTracks: () => [] } as unknown as MediaStream)
    await joining
    expect(reducers.updateVoiceState).toHaveBeenCalledExactlyOnceWith(42, false, false, false, false)
  })

  it('claims presence and reports the live call again after a database reconnect', async () => {
    const room = await joinLiveKitVoice(42)
    Object.assign(room.localParticipant, { isMicrophoneEnabled: false, isScreenShareEnabled: true })
    useVoiceStore.setState({ participantsByChannel: { 42: [{ userIdentity: mocks.identity!, deafened: true } as never] } })
    await reassertCallPresence()
    expect(mocks.joinVoice).toHaveBeenCalledTimes(2)
    expect(reducers.updateVoiceState).toHaveBeenLastCalledWith(42, true, true, true, false)
    useVoiceStore.setState({ participantsByChannel: {} })
    await leaveLiveKitVoice(42, room)
    await reassertCallPresence()
    expect(mocks.joinVoice).toHaveBeenCalledTimes(2)
  })

  it('ends the call in a group the caller left, but not while groups are still loading', async () => {
    const group = { id: 7, name: null, ownerIdentity: 'x', createdAt: '' }
    await joinLiveKitGroupVoice(7)
    useGroupStore.setState({ supported: null, groups: [] })
    endCallForLostGroup()
    useGroupStore.setState({ supported: true, groups: [group] })
    endCallForLostGroup()
    expect(mocks.leaveGroup).not.toHaveBeenCalled()
    useGroupStore.setState({ supported: true, groups: [] })
    endCallForLostGroup()
    await vi.waitFor(() => expect(mocks.leaveGroup).toHaveBeenCalledWith(7))
    expect(useVoiceSessionStore.getState()).toMatchObject({ room: null, joinedGroupId: null })
  })

  it('releases presence and clears joining state when token minting fails', async () => {
    mocks.token.mockRejectedValueOnce(new Error('Invalid auth session.'))
    await expect(joinLiveKitVoice(42)).rejects.toThrow('Invalid auth session.')
    expect(mocks.order).toEqual(['join:42', 'token:42', 'leave:42'])
    expect(useVoiceSessionStore.getState()).toMatchObject({ room: null, joinedChannelId: null, joining: false })
  })

  it('does not release another session\'s presence when the join itself is rejected', async () => {
    mocks.joinVoice.mockRejectedValueOnce(new Error('Channel is full'))
    await expect(joinLiveKitVoice(42)).rejects.toThrow('Channel is full')
    expect(mocks.leaveVoice).not.toHaveBeenCalled()
    expect(mocks.token).not.toHaveBeenCalled()
    expect(useVoiceSessionStore.getState().joining).toBe(false)
  })

  it.each(['channel', 'dm'] as const)('stops %s capture and clears local ownership before a failed backend leave', async kind => {
    const room = kind === 'channel' ? await joinLiveKitVoice(42) : await joinLiveKitDmVoice('partner')
    const leave = deferred()
    if (kind === 'channel') mocks.leaveVoice.mockReturnValueOnce(leave.promise)
    else mocks.leaveDm.mockReturnValueOnce(leave.promise)
    const ending = kind === 'channel' ? leaveLiveKitVoice(42, room) : leaveLiveKitDmVoice('partner', room)
    expect(room.disconnect).toHaveBeenCalled()
    expect(room.localParticipant.trackPublications.get('mic')!.track!.stop).toHaveBeenCalled()
    expect(useVoiceSessionStore.getState().room).toBeNull()
    expect(useDmVoiceSessionStore.getState().room).toBeNull()
    leave.reject(new Error('Backend offline'))
    await ending
    expect(mocks.toastError).toHaveBeenCalledWith(expect.stringContaining('Call ended on this device'), expect.objectContaining({ action: expect.objectContaining({ label: 'Retry' }) }))
    await retryCallCleanup()
    expect(kind === 'channel' ? mocks.leaveVoice : mocks.leaveDm).toHaveBeenCalledTimes(2)
  })

  it('releases all local capture tracks and silences attached remote audio on hang-up', async () => {
    const room = await joinLiveKitVoice(42)
    const camera = { stop: vi.fn() }
    const screen = { stop: vi.fn() }
    room.localParticipant.trackPublications.set('camera', { track: camera } as never)
    room.localParticipant.trackPublications.set('screen', { track: screen } as never)
    const element = { pause: vi.fn(), srcObject: {} }
    const detach = vi.fn(() => [element])
    room.remoteParticipants.values().next().value!.audioTrackPublications.set('audio', { audioTrack: { detach } } as never)
    await leaveLiveKitVoice(42, room)
    expect(camera.stop).toHaveBeenCalled()
    expect(screen.stop).toHaveBeenCalled()
    expect(element.pause).toHaveBeenCalled()
    expect(element.srcObject).toBeNull()
  })

  it('closes a channel call before joining a DM and closes the DM before joining another channel', async () => {
    const channel = await joinLiveKitVoice(42)
    const dm = await joinLiveKitDmVoice('partner')
    expect(channel.disconnect).toHaveBeenCalled()
    expect(mocks.order.indexOf('stopCapture')).toBeLessThan(mocks.order.indexOf('join:dm:partner'))
    expect(useVoiceSessionStore.getState().room).toBeNull()
    expect(useDmVoiceSessionStore.getState().room).toBe(dm)
    const next = await joinLiveKitVoice(43)
    expect(dm.disconnect).toHaveBeenCalled()
    expect(useVoiceSessionStore.getState().room).toBe(next)
    expect(useDmVoiceSessionStore.getState()).toMatchObject({ room: null, joinedPartnerIdentity: null })
    expect(mocks.leaveDm).toHaveBeenCalledWith('partner')
  })

  it('never installs a late join after a newer call was requested', async () => {
    const token = deferred<string>()
    mocks.token.mockReturnValueOnce(token.promise)
    const first = joinLiveKitVoice(42).catch(error => error)
    await vi.waitFor(() => expect(mocks.token).toHaveBeenCalled())
    const next = joinLiveKitDmVoice('partner')
    token.resolve('late-token')
    expect(await first).toMatchObject({ name: 'AbortError' })
    const room = await next
    expect(mocks.rooms).toHaveLength(1)
    expect(useVoiceSessionStore.getState().room).toBeNull()
    expect(useDmVoiceSessionStore.getState().room).toBe(room)
    expect(mocks.order.indexOf('leave:42')).toBeLessThan(mocks.order.indexOf('join:dm:partner'))
  })

  it('cancels a connecting room immediately and never enables its microphone after cancellation', async () => {
    const connecting = deferred()
    mocks.connect.mockReturnValueOnce(connecting.promise)
    const joining = joinLiveKitVoice(42).catch(error => error)
    await vi.waitFor(() => expect(mocks.rooms).toHaveLength(1))
    const room = mocks.rooms[0]
    const ending = leaveLiveKitVoice(42, null)
    expect(room.disconnect).toHaveBeenCalled()
    expect(useVoiceSessionStore.getState().joining).toBe(false)
    expect(await joining).toMatchObject({ name: 'AbortError' })
    await ending
    const next = await joinLiveKitDmVoice('partner')
    connecting.resolve()
    await vi.waitFor(() => expect(room.state).toBe('disconnected'))
    expect(room.localParticipant.setMicrophoneEnabled).not.toHaveBeenCalled()
    expect(useVoiceSessionStore.getState().room).toBeNull()
    expect(useDmVoiceSessionStore.getState().room).toBe(next)
  })

  it('cannot resurrect a call after sign-out or release presence in a new account', async () => {
    const token = deferred<string>()
    mocks.token.mockReturnValueOnce(token.promise)
    const joining = joinLiveKitDmVoice('partner').catch(error => error)
    await vi.waitFor(() => expect(mocks.token).toHaveBeenCalled())
    resetCallSessions()
    mocks.identity = 'new-account'
    token.resolve('old-account-token')
    expect(await joining).toMatchObject({ name: 'AbortError' })
    expect(mocks.rooms).toHaveLength(0)
    expect(mocks.leaveDm).not.toHaveBeenCalled()
    expect(useDmVoiceSessionStore.getState()).toMatchObject({ room: null, joining: false })
  })

  it('stops a room waiting for microphone permission and does not publish after sign-out', async () => {
    const permission = deferred<MediaStream>()
    const getUserMedia = vi.fn(() => permission.promise)
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } })
    const joining = joinLiveKitVoice(42).catch(error => error)
    await vi.waitFor(() => expect(getUserMedia).toHaveBeenCalled())
    const room = mocks.rooms[0]
    resetCallSessions()
    expect(room.disconnect).toHaveBeenCalled()
    const stop = vi.fn()
    permission.resolve({ getTracks: () => [{ stop }] } as unknown as MediaStream)
    expect(await joining).toMatchObject({ name: 'AbortError' })
    expect(stop).toHaveBeenCalled()
    expect(room.localParticipant.setMicrophoneEnabled).not.toHaveBeenCalled()
  })

  it('can join a new call while an old microphone permission prompt is still pending', async () => {
    const permission = deferred<MediaStream>()
    const stop = vi.fn()
    const stream = { getTracks: () => [{ stop }] } as unknown as MediaStream
    const getUserMedia = vi.fn().mockReturnValueOnce(permission.promise).mockResolvedValue(stream)
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } })
    const first = joinLiveKitVoice(42).catch(error => error)
    await vi.waitFor(() => expect(getUserMedia).toHaveBeenCalled())
    const oldRoom = mocks.rooms[0]
    const next = await joinLiveKitDmVoice('partner')
    expect(await first).toMatchObject({ name: 'AbortError' })
    expect(useDmVoiceSessionStore.getState().room).toBe(next)
    permission.resolve(stream)
    await vi.waitFor(() => expect(stop).toHaveBeenCalledTimes(2))
    expect(oldRoom.localParticipant.setMicrophoneEnabled).not.toHaveBeenCalled()
  })

  it('ignores an old hang-up handler after rejoining the same channel', async () => {
    const old = await joinLiveKitVoice(42)
    await leaveLiveKitVoice(42, old)
    const current = await joinLiveKitVoice(42)
    await leaveLiveKitVoice(42, old)
    expect(current.disconnect).not.toHaveBeenCalled()
    expect(useVoiceSessionStore.getState().room).toBe(current)
    expect(mocks.leaveVoice).toHaveBeenCalledTimes(1)
  })

  it('stops a camera that finishes enabling after hang-up without retrying capture', async () => {
    const room = await joinLiveKitVoice(42)
    const camera = deferred()
    vi.mocked(room.localParticipant.setCameraEnabled).mockImplementationOnce(async () => {
      await camera.promise
      room.localParticipant.trackPublications.set('camera', { track: { stop } } as never)
      return undefined
    })
    const stop = vi.fn()
    const enabling = setLocalCameraEnabled(room, true, 'camera-id').catch(error => error)
    await vi.waitFor(() => expect(room.localParticipant.setCameraEnabled).toHaveBeenCalled())
    await leaveLiveKitVoice(42, room)
    camera.resolve()
    const error = await enabling
    expect(error).toMatchObject({ name: 'AbortError' })
    expect(isCallCancelled(error)).toBe(true)
    expect(stop).toHaveBeenCalled()
    expect(room.localParticipant.setCameraEnabled).toHaveBeenCalledTimes(1)
  })

  it('does not resurface an old cleanup error after switching accounts', async () => {
    const room = await joinLiveKitVoice(42)
    const cleanup = deferred()
    mocks.leaveVoice.mockReturnValueOnce(cleanup.promise)
    const ending = leaveLiveKitVoice(42, room)
    await vi.waitFor(() => expect(mocks.leaveVoice).toHaveBeenCalled())
    resetCallSessions()
    mocks.identity = 'new-account'
    cleanup.reject(new Error('Old cleanup failed'))
    await ending
    expect(mocks.toastError).not.toHaveBeenCalled()
    await retryCallCleanup()
    expect(mocks.leaveVoice).toHaveBeenCalledTimes(1)
  })

  it('does not let cleanup retries remove a newer call to the same target', async () => {
    const old = await joinLiveKitVoice(42)
    mocks.leaveVoice.mockRejectedValueOnce(new Error('Offline'))
    await leaveLiveKitVoice(42, old)
    const current = await joinLiveKitVoice(42)
    await retryCallCleanup()
    expect(mocks.leaveVoice).toHaveBeenCalledTimes(1)
    expect(useVoiceSessionStore.getState().room).toBe(current)
    expect(current.disconnect).not.toHaveBeenCalled()
  })

  it('drops queued cleanup retries on sign-out', async () => {
    const room = await joinLiveKitDmVoice('partner')
    mocks.leaveDm.mockRejectedValueOnce(new Error('Offline'))
    await leaveLiveKitDmVoice('partner', room)
    resetCallSessions()
    mocks.identity = 'new-account'
    await retryCallCleanup()
    expect(mocks.leaveDm).toHaveBeenCalledTimes(1)
  })
})

describe('camera start failures', () => {
  // Chromium on Windows rejects a camera that won't start with an AbortError, the
  // same name call cancellation uses. Treating it as a hang-up made the camera
  // button silently do nothing.
  it('reports a camera that fails to start instead of treating it as a hang-up', () => {
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: vi.fn() } })
    const timeout = new DOMException('Timeout starting video source', 'AbortError')
    expect(isCallCancelled(timeout)).toBe(false)
    expect(getCaptureErrorMessage('camera', timeout)).toMatch(/^Couldn.t start your camera/)
    expect(getCaptureErrorMessage('camera', new DOMException('Could not start video source', 'NotReadableError'))).toMatch(/^Couldn.t start your camera/)
    const blocked = getCaptureErrorMessage('camera', new DOMException('Permission denied by system', 'NotAllowedError'))
    expect(blocked).toMatch(/^Your system is blocking camera access/)
    expect(privacySettingsDevice(blocked)).toBe('camera')
    expect(privacySettingsDevice(getCaptureErrorMessage('microphone', timeout))).toBe('microphone')
    expect(privacySettingsDevice('Not in this voice channel')).toBeNull()
    expect(getCaptureErrorMessage('microphone', new DOMException('Requested device not found', 'NotFoundError'))).toBe('No microphone found. Connect one, then try again.')
  })
})

describe('blocked camera or microphone', () => {
  it('points the browser at its site settings and the desktop app at the OS, since the app grants itself', () => {
    const denied = new DOMException('Permission denied', 'NotAllowedError')
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: vi.fn() } })
    expect(getCaptureErrorMessage('camera', denied)).toMatch(/site settings/)
    expect(privacySettingsDevice(getCaptureErrorMessage('camera', denied))).toBeNull()
    mocks.desktop = true
    expect(privacySettingsDevice(getCaptureErrorMessage('camera', denied))).toBe('camera')
  })
})

describe('screen share failures', () => {
  it('stays quiet when the picker is closed and names a system block', () => {
    // Chromium (and WebView2) report a closed picker as "Permission denied".
    expect(getScreenShareErrorMessage(new DOMException('Permission denied', 'NotAllowedError'))).toBeNull()
    expect(getScreenShareErrorMessage(new DOMException('The request is not allowed by the user agent or the platform in the current context.', 'NotAllowedError'))).toBeNull()
    expect(getScreenShareErrorMessage(new DOMException('Permission denied by system', 'NotAllowedError'))).toMatch(/^Your system is blocking screen recording/)
    expect(getScreenShareErrorMessage(new DOMException('Could not start video source', 'NotReadableError'))).toBe('Could not start video source')
  })
})
