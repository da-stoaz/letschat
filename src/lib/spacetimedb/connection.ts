import { CompatibilityError, ensureServerCompatibility } from '../compatibility'
import { DbConnection, tables } from '../../generated'
import { cancelPendingRefreshes, watchLiveTables } from './events'
import { syncAll, syncAuditLog, syncGroupState, syncSpaceRoles, resetClientState } from './sync'
import { useAuditLogStore } from '../../stores/auditLogStore'
import { useSpaceRolesStore } from '../../stores/spaceRolesStore'
import { useGroupStore } from '../../stores/groupStore'
import { notify } from '../notifications'
import { clearStoredAuthSessionToken } from '../authService'
import { useConnectionStore, type ConnectionStatus } from '../../stores/connectionStore'
import { useServerConfigStore } from '../../stores/serverConfigStore'
import { isDesktopTauriRuntime } from '../tauri'
import { WEB_WS_COMPRESSION } from '../runtimeConfig'
import { startHistoryRefresh } from './historyRefresh'
import { cancelHistoryRequests } from './history'

export type SpacetimeDBClient = {
  connection: DbConnection | null
  connect: () => Promise<void>
  disconnect: () => void
  call: <TArgs extends Record<string, unknown>>(reducer: string, args?: TArgs) => Promise<void>
}

// ─── Module state ─────────────────────────────────────────────────────────────

let connection: DbConnection | null = null
let subscriptionHandle: { unsubscribe: () => void } | null = null
let groupSubscriptionHandle: { unsubscribe: () => void } | null = null
let auditSubscriptionHandle: { unsubscribe: () => void } | null = null
let connectPromise: Promise<void> | null = null
let liveEventsEnabled = false
let stopHistoryRefresh: (() => void) | null = null

// ─── Keepalive + reconnect ─────────────────────────────────────────────────
// The SpacetimeDB SDK has no built-in heartbeat or auto-reconnect (it only
// flips `isActive` on close). The server closes idle sockets after its
// `idle_timeout` (30s by default) if it sees no client data, and proxies like
// Cloudflare cull idle WebSockets too. So we send a cheap reducer round-trip on
// an interval to keep the socket warm, and reconnect with backoff when it drops.
let heartbeatTimer: ReturnType<typeof setInterval> | null = null
let heartbeatInFlight = false
let reconnectTimer: ReturnType<typeof setTimeout> | null = null
let reconnectAttempts = 0
// Set while a caller-initiated disconnect() is in effect, to suppress the
// automatic reconnect that would otherwise fire on the resulting close.
let intentionalDisconnect = false
/**
 * Bumped by every disconnect(). A connect() started under an older generation
 * was abandoned by a sign-out: it must not try the next URI candidate or the
 * compression fallback (each would open a fresh socket after the sign-out),
 * start the heartbeat, or report an error (BUG_ANALYSIS E2).
 */
let connectionGeneration = 0

// Reliability-first WS compression (web only). The SDK's gzip path decodes via
// the browser DecompressionStream API; real browsers support it (a bandwidth
// win), but Tauri's WKWebView does not — there compression must stay 'none'.
// On web we attempt 'gzip' but, if a compressed socket ever fails to ESTABLISH,
// we downgrade to 'none' for the rest of the session and reconnect — so an
// exotic browser/proxy that mangles gzip frames can never strand the client.
// Bounded to one downgrade per session; never flaps back to gzip.
let webCompressionDowngraded = false

// Comfortably under the server's 30s default `idle_timeout` and a typical ~100s
// proxy idle cull, with margin for a slow round-trip.
const HEARTBEAT_INTERVAL_MS = 25_000
const RECONNECT_BASE_DELAY_MS = 1_000
const RECONNECT_MAX_DELAY_MS = 30_000

// Picks the WebSocket compression mode for the next connection attempt.
// Desktop (WKWebView): always 'none'. Web: 'gzip' by default, unless an operator
// forces it off via VITE_WEB_WS_COMPRESSION='none' or a prior gzip connect
// failed and we auto-downgraded this session.
function pickCompression(): 'gzip' | 'none' {
  if (isDesktopTauriRuntime()) return 'none'
  if (WEB_WS_COMPRESSION === 'none') return 'none'
  return webCompressionDowngraded ? 'none' : 'gzip'
}

// ─── Internal helpers ─────────────────────────────────────────────────────────

function setStatus(status: ConnectionStatus, errorMessage?: string | null): void {
  useConnectionStore.getState().setStatus(status, errorMessage)
}

// Tear down the active connection's subscription and handle, then drop it.
// `closeSocket` also disconnects the underlying WebSocket — skip it when we're
// already inside the SDK's onDisconnect, where the socket is closed and
// re-closing it could re-enter the callback.
function teardownConnection(closeSocket = false): void {
  stopHistoryRefresh?.()
  stopHistoryRefresh = null
  cancelHistoryRequests()
  subscriptionHandle?.unsubscribe()
  subscriptionHandle = null
  try { groupSubscriptionHandle?.unsubscribe() } catch { /* it may have failed on an older module */ }
  groupSubscriptionHandle = null
  try { auditSubscriptionHandle?.unsubscribe() } catch { /* it may have failed on an older module */ }
  auditSubscriptionHandle = null
  liveEventsEnabled = false
  // A queued rebuild closes over THIS connection; running it after a reconnect
  // would repopulate the stores from a dead connection's cache.
  cancelPendingRefreshes()
  if (closeSocket) connection?.disconnect()
  connection = null
}

// ─── Token storage ────────────────────────────────────────────────────────────

const SPACETIMEDB_TOKEN_KEY = 'spacetimedb.auth_token'

export const REAUTHENTICATION_REQUIRED_MESSAGE =
  'Your session is no longer valid. Please sign in again.'

export function getStoredToken(): string | undefined {
  const token = localStorage.getItem(SPACETIMEDB_TOKEN_KEY)
  return token ?? undefined
}

export function setStoredToken(token: string): void {
  localStorage.setItem(SPACETIMEDB_TOKEN_KEY, token)
}

export function clearStoredToken(): void {
  localStorage.removeItem(SPACETIMEDB_TOKEN_KEY)
}

export function getCurrentSessionToken(): string | null {
  return getStoredToken() ?? null
}

// ─── Error helpers ────────────────────────────────────────────────────────────

function getConnectionErrorDetails(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message.trim()
  }
  if (typeof error === 'string' && error.trim().length > 0) {
    return error.trim()
  }
  if (error && typeof error === 'object') {
    const maybeEvent = error as { type?: unknown; message?: unknown }
    if (typeof maybeEvent.message === 'string' && maybeEvent.message.trim().length > 0) {
      return maybeEvent.message.trim()
    }
    if (typeof maybeEvent.type === 'string' && maybeEvent.type.trim().length > 0) {
      return `${maybeEvent.type.trim()} event`
    }
  }
  const fallback = String(error)
  return fallback === '[object Event]' ? 'network event' : fallback
}

// ─── URI resolution ───────────────────────────────────────────────────────────

function canonicalizeUriCandidate(raw: string): string {
  try {
    const parsed = new URL(raw.trim())
    if (parsed.pathname === '/' && !parsed.search && !parsed.hash) {
      return `${parsed.protocol}//${parsed.host}`
    }
    return parsed.toString()
  } catch {
    return raw.trim()
  }
}

function buildSpacetimeUriCandidates(raw: string): string[] {
  const trimmed = raw.trim()
  if (!trimmed) return ['ws://127.0.0.1:4300']

  const orderedCandidates: string[] = []
  const seenCandidates = new Set<string>()
  const pushCandidate = (candidate: string): void => {
    const canonical = canonicalizeUriCandidate(candidate)
    if (!canonical) return
    if (seenCandidates.has(canonical)) return
    seenCandidates.add(canonical)
    orderedCandidates.push(canonical)
  }

  pushCandidate(trimmed)

  try {
    const parsed = new URL(trimmed)
    const hostname = parsed.hostname.toLowerCase()
    const isLoopback = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1'
    if (!isLoopback) return orderedCandidates

    const loopbackHosts = ['127.0.0.1', 'localhost', '::1']
    for (const host of loopbackHosts) {
      try {
        const next = new URL(parsed.toString())
        next.hostname = host
        pushCandidate(next.toString())
      } catch {
        // Ignore malformed host rewrites and continue with remaining candidates.
      }
    }
  } catch {
    // Keep the original raw URI as-is when URL parsing fails.
  }

  return orderedCandidates
}

// ─── Connection lifecycle ─────────────────────────────────────────────────────

// Budget for the whole handshake AND the initial sync — it is only cleared in
// `onApplied`, once every subscribed row has arrived. 5s used to be the limit,
// which the most active users could not meet: their history is the largest and
// the initial apply was quadratic in it, so they saw "Connection Error" against
// a perfectly healthy server, and it got worse with every message they sent.
// The quadratic behaviour is gone (see watchLiveTables), but the transfer is
// still unbounded until the message view is (BUG_ANALYSIS C3), so this stays
// generous rather than tight.
const SPACETIMEDB_CONNECT_TIMEOUT_MS = 45_000

async function connectWithUri(uri: string, database: string, reportErrors: boolean): Promise<void> {
  let appliedOnce = false
  // True once this connection has fully applied its initial sync. Distinguishes
  // an established connection that later drops (→ auto-reconnect) from an
  // initial-handshake failure (→ let connect()'s candidate loop handle it).
  let establishedThisConnection = false
  let resolveApplied: (() => void) | null = null
  let rejectApplied: ((error: unknown) => void) | null = null
  const firstSyncApplied = new Promise<void>((resolve, reject) => {
    resolveApplied = resolve
    rejectApplied = reject
  })
  const rejectIfPending = (error: unknown): void => {
    if (appliedOnce) return
    appliedOnce = true
    rejectApplied?.(error)
  }
  const connectTimeout = setTimeout(() => {
    rejectIfPending(
      new Error(
        `Timed out connecting to SpacetimeDB at ${uri}. Ensure \`spacetime start\` is running and the module is published.`,
      ),
    )
  }, SPACETIMEDB_CONNECT_TIMEOUT_MS)

  try {
    const builder = DbConnection.builder()
      .withUri(uri)
      .withDatabaseName(database)
      .withLightMode(false)
      // WebSocket message compression. Desktop stays 'none' because the SDK's
      // gzip path decompresses by async-iterating a DecompressionStream, which
      // Tauri's WKWebView does not support — every incoming message throws
      // `undefined is not a function (near '...chunk of decompressedStream...')`
      // and the connection never completes. Real browsers support it, so web
      // uses 'gzip' (with a one-shot auto-downgrade in connect()). See
      // pickCompression().
      .withCompression(pickCompression())
      .withToken(getStoredToken())
      .onConnect((_conn, identity, token) => {
        const identityString =
          identity && typeof identity === 'object' && 'toHexString' in identity ?
            (identity as { toHexString(): string }).toHexString()
          : String(identity)
        setStatus('connected')
        useConnectionStore.getState().setIdentity(identityString as import('../../types/domain').Identity)
        setStoredToken(token)
      })
      .onDisconnect(() => {
        setStatus('disconnected')
        // Drop the stale handle so the next `connect()`/`call()` rebuilds the
        // socket instead of firing reducers into a closed WebSocket (which
        // never ack and hang forever). A WS culled mid-idle — e.g. by a proxy's
        // ~100s idle timeout — leaves the SDK object non-null but inactive, so
        // guarding on null alone is not enough.
        if (connection === nextConnection) {
          teardownConnection()
        }
        stopHeartbeat()
        // Auto-reconnect only an established connection that dropped — not an
        // initial handshake failure, which connect()'s own error path owns.
        if (establishedThisConnection && !intentionalDisconnect) {
          scheduleReconnect()
        }
        rejectIfPending(new Error('Disconnected before initial data sync completed.'))
      })
      .onConnectError((_ctx, error) => {
        void _ctx
        const details = getConnectionErrorDetails(error)
        const wrapped = new Error(`SpacetimeDB connection failed at ${uri} (${details}).`)
        rejectIfPending(wrapped)
        if (reportErrors) {
          void onError(wrapped)
        }
      })

    const nextConnection = builder.build()
    connection = nextConnection
    watchLiveTables(nextConnection, () => liveEventsEnabled)

    subscriptionHandle = nextConnection
      .subscriptionBuilder()
      .onApplied(() => {
        syncAll(nextConnection)
        useConnectionStore.getState().setSynced(true)
        liveEventsEnabled = true
        establishedThisConnection = true
        if (appliedOnce) return
        stopHistoryRefresh = startHistoryRefresh(nextConnection)
        appliedOnce = true
        clearTimeout(connectTimeout)
        resolveApplied?.()
      })
      .onError((_ctx) => {
        void _ctx
        if (reportErrors) {
          void onError(new Error('Subscription failed'))
        }
        clearTimeout(connectTimeout)
        rejectIfPending(new Error('Subscription failed'))
      })
      .subscribe([
        tables.my_visible_users,
        tables.my_servers,
        tables.my_server_members,
        tables.discover_server_member_counts,
        tables.my_channels,
        tables.my_channel_messages,
        tables.my_pinned_messages,
        tables.my_voice_participants,
        tables.my_friends,
        tables.my_blocks,
        tables.my_direct_messages,
        tables.my_dm_voice_participants,
        tables.my_presence_states,
        tables.my_typing_states,
        tables.my_read_states,
        tables.my_invites,
        tables.my_join_requests,
        tables.my_dm_server_invites,
        tables.my_bans,
      ])

    // Group DMs are optional: a module from before them has no such views, and
    // a failed query must not take the required subscription above down with
    // it (protocol 1 is additive in both directions). The groups UI stays
    // hidden until this applies.
    groupSubscriptionHandle = nextConnection
      .subscriptionBuilder()
      .onApplied(() => syncGroupState(nextConnection))
      .onError(() => useGroupStore.getState().setSupported(false))
      .subscribe([
        tables.my_groups,
        tables.my_group_members,
        tables.my_group_messages,
        tables.my_group_voice_participants,
      ])

    // The space audit log and roles are optional for the same reason: older
    // modules have no such views, so the Audit log and Roles tabs stay hidden
    // and permissions fall back to the fixed Owner/Moderator/Member roles.
    auditSubscriptionHandle = nextConnection
      .subscriptionBuilder()
      .onApplied(() => {
        syncAuditLog(nextConnection)
        syncSpaceRoles(nextConnection)
        useAuditLogStore.getState().setSupported(true)
        useSpaceRolesStore.getState().setSupported(true)
      })
      .onError(() => {
        useAuditLogStore.getState().setSupported(false)
        useSpaceRolesStore.getState().setSupported(false)
      })
      .subscribe([
        tables.my_space_audit_log,
        tables.my_space_roles,
        tables.my_space_member_roles,
        tables.my_channel_role_access,
      ])

    await firstSyncApplied
  } finally {
    clearTimeout(connectTimeout)
    if (!appliedOnce) {
      teardownConnection(true)
    }
  }
}

function startHeartbeat(): void {
  stopHeartbeat()
  heartbeatTimer = setInterval(() => {
    void runHeartbeat()
  }, HEARTBEAT_INTERVAL_MS)
}

function stopHeartbeat(): void {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer)
    heartbeatTimer = null
  }
  heartbeatInFlight = false
}

async function runHeartbeat(): Promise<void> {
  // Reconnect is owned by the onDisconnect → scheduleReconnect path; if we're
  // not live, do nothing and let that path bring us back.
  if (heartbeatInFlight || !connection?.isActive) return
  heartbeatInFlight = true
  try {
    // touch_presence is a single-row upsert: it keeps the WebSocket warm (so the
    // server's idle_timeout and the proxy's idle cull never fire) and doubles as
    // a liveness probe — if it can't round-trip within call()'s timeout, the
    // socket is a zombie.
    await call('touchPresence')
  } catch {
    // Zombie socket: force a clean teardown so onDisconnect nulls the handle and
    // schedules a backoff reconnect.
    connection?.disconnect()
  } finally {
    heartbeatInFlight = false
  }
}

function scheduleReconnect(): void {
  if (intentionalDisconnect || reconnectTimer) return
  // Exponential backoff with jitter: half fixed, half random, capped.
  const ceiling = Math.min(RECONNECT_MAX_DELAY_MS, RECONNECT_BASE_DELAY_MS * 2 ** reconnectAttempts)
  const delay = ceiling / 2 + Math.random() * (ceiling / 2)
  reconnectAttempts += 1
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null
    void connect().catch((error: unknown) => {
      if (error instanceof CompatibilityError && !error.retryable) return
      scheduleReconnect()
    })
  }, delay)
}

export interface ConnectOptions {
  /**
   * The caller admitted this exact server a moment ago (`selectServer`). Every
   * other connect, reconnects included, re-checks compatibility first.
   */
  compatibilityChecked?: boolean
}

export async function connect(options: ConnectOptions = {}): Promise<void> {
  intentionalDisconnect = false
  const generation = connectionGeneration
  const abandoned = () => generation !== connectionGeneration
  if (connection?.isActive) return
  if (connectPromise) return connectPromise

  const serverConfig = useServerConfigStore.getState().config
  if (!serverConfig) {
    throw new Error('Server not configured. Please complete setup first.')
  }
  const { spacetimedbUri: SPACETIMEDB_URI, spacetimedbDatabase: SPACETIMEDB_DATABASE } = serverConfig

  const attemptPromise = (async () => {
    setStatus('connecting')
    // Skipping this saves a full round trip on every start: selectServer has
    // just fetched and committed the same discovery document.
    if (!options.compatibilityChecked) await ensureServerCompatibility(serverConfig, true)
    if (abandoned()) return

    // `reportErrors` controls whether a final-candidate failure surfaces a
    // user-facing "Connection Error" notification. We suppress it on the first
    // (gzip) pass when a silent compression downgrade can still recover, so the
    // reliability fallback stays transparent — the user only sees an error if
    // the uncompressed retry also fails.
    const tryAllCandidates = async (reportErrors: boolean): Promise<void> => {
      const uriCandidates = buildSpacetimeUriCandidates(SPACETIMEDB_URI)
      const errors: string[] = []

      for (const [index, candidate] of uriCandidates.entries()) {
        if (abandoned()) throw new Error('Connection attempt abandoned by sign-out.')
        const isLastCandidate = index === uriCandidates.length - 1
        try {
          await connectWithUri(candidate, SPACETIMEDB_DATABASE, isLastCandidate && reportErrors)

          // Keep discovered/pinned endpoints stable; loopback fallback is transport-local.
          return
        } catch (error) {
          errors.push(`${candidate} -> ${getConnectionErrorDetails(error)}`)
        }
      }

      throw new Error(
        `SpacetimeDB connection failed at ${SPACETIMEDB_URI}. Tried ${uriCandidates.length} URI(s): ${errors.join('; ')}`,
      )
    }

    // Reliability net: if a web client fails to establish a COMPRESSED socket,
    // we downgrade to uncompressed once and retry the whole connect — so a gzip
    // path an exotic browser/proxy can't handle never strands us. Only on web,
    // only while still using gzip, only once. Because that retry can still
    // recover, the first (gzip) pass suppresses the user-facing error toast.
    const connectWithCompressionFallback = async (): Promise<void> => {
      const canDowngrade = !isDesktopTauriRuntime() && !webCompressionDowngraded && pickCompression() === 'gzip'
      try {
        await tryAllCandidates(!canDowngrade)
      } catch (error) {
        if (canDowngrade && !abandoned()) {
          webCompressionDowngraded = true
          console.warn('[spacetimedb] compressed connect failed; retrying without WebSocket compression')
          await tryAllCandidates(true)
        } else {
          throw error
        }
      }
    }

    try {
      await connectWithCompressionFallback()
    } catch (error) {
      // Never replace a rejected account token with a fresh anonymous identity.
      // End the whole local session instead, so stale account data disappears
      // and the user gets an explicit sign-in prompt.
      if (getStoredToken() && /verify token/i.test(getConnectionErrorDetails(error))) {
        clearStoredToken()
        clearStoredAuthSessionToken()
        disconnect()
        throw new Error(REAUTHENTICATION_REQUIRED_MESSAGE, { cause: error })
      }
      throw error
    }
  })()

  connectPromise = attemptPromise
  try {
    await attemptPromise
    if (abandoned()) return
    reconnectAttempts = 0
    startHeartbeat()
  } catch (error) {
    // The rejected-token path above signs out itself; its error must still
    // reach the caller so the UI can prompt for a fresh sign-in.
    const reauthRequired = error instanceof Error && error.message === REAUTHENTICATION_REQUIRED_MESSAGE
    if (abandoned() && !reauthRequired) return
    // Surface the failure as a terminal state so the UI can show an error +
    // retry instead of an eternal "connecting" spinner. Every connect attempt
    // is bounded by SPACETIMEDB_CONNECT_TIMEOUT_MS, so this always fires within
    // a few seconds of a bad server/schema/network rather than hanging.
    setStatus('error', getConnectionErrorDetails(error))
    throw error
  } finally {
    if (connectPromise === attemptPromise) connectPromise = null
  }
}

export function disconnect(): void {
  // Suppress auto-reconnect and stop the heartbeat for a caller-initiated close.
  intentionalDisconnect = true
  connectionGeneration += 1
  stopHeartbeat()
  if (reconnectTimer) {
    clearTimeout(reconnectTimer)
    reconnectTimer = null
  }
  reconnectAttempts = 0
  if (connection) {
    const offlineReducer = connection.reducers?.setPresenceOffline
    if (typeof offlineReducer === 'function') {
      void offlineReducer({}).catch(() => undefined)
    }
  }
  teardownConnection(true)
  connectPromise = null
  setStatus('disconnected')
  resetClientState()
}

const REDUCER_CALL_TIMEOUT_MS = 15000

export async function call<TArgs extends Record<string, unknown>>(reducer: string, args?: TArgs): Promise<void> {
  // Reconnect on a dead/stale socket, not just a null one. A WebSocket culled
  // mid-idle leaves `connection` non-null but inactive; firing a reducer into
  // it never acks and hangs forever. `connect()` is idempotent (no-ops when
  // already active) and rebuilds when not.
  if (!connection?.isActive) {
    await connect()
  }

  const currentConnection = connection
  if (!currentConnection?.isActive) {
    throw new Error('SpacetimeDB connection is not available')
  }

  const reducersByName = currentConnection.reducers as unknown as
    Record<string, ((args?: Record<string, unknown>) => Promise<void>) | undefined>
  const reducerFn = reducersByName?.[reducer]
  if (typeof reducerFn !== 'function') {
    throw new Error(`Reducer not found: ${reducer}`)
  }

  await withCallTimeout(reducerFn(args ?? {}), `Reducer "${reducer}"`)
}

// Bound a call so a silently-dropped socket surfaces as an error the caller can
// retry, instead of an indefinitely pending promise.
async function withCallTimeout<T>(pending: Promise<T>, label: string): Promise<T> {
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timeoutHandle = setTimeout(
      () => reject(new Error(`${label} timed out after ${REDUCER_CALL_TIMEOUT_MS}ms`)),
      REDUCER_CALL_TIMEOUT_MS,
    )
  })
  try {
    return await Promise.race([pending, timeout])
  } finally {
    clearTimeout(timeoutHandle)
  }
}

/**
 * Call a module procedure and return its rows.
 *
 * Procedures are the read-side counterpart to `call`: they return a value to
 * this caller and broadcast nothing, which is what makes them the way to page
 * history the subscription views deliberately leave out (see `history.ts`).
 */
export async function callProcedure<TResult>(
  procedure: string,
  args: Record<string, unknown>,
): Promise<TResult> {
  if (!connection?.isActive) {
    await connect()
  }

  const currentConnection = connection
  if (!currentConnection?.isActive) {
    throw new Error('SpacetimeDB connection is not available')
  }

  const proceduresByName = currentConnection.procedures as unknown as
    Record<string, ((args: Record<string, unknown>) => Promise<unknown>) | undefined>
  const procedureFn = proceduresByName?.[procedure]
  if (typeof procedureFn !== 'function') {
    throw new Error(`Procedure not found: ${procedure}`)
  }

  return (await withCallTimeout(procedureFn(args), `Procedure "${procedure}"`)) as TResult
}

// ─── Connection lifecycle callbacks ──────────────────────────────────────────

export const onConnect = async (): Promise<void> => {
  setStatus('connected')
}

export const onDisconnect = async (): Promise<void> => {
  setStatus('disconnected')
}

export const onError = async (error: unknown): Promise<void> => {
  setStatus('disconnected')
  const body = error instanceof Error ? error.message : 'Unknown connection error'
  await notify('system', {
    title: 'Connection Error',
    body,
    dedupeKey: `connection_error:${body}`,
    // Repeats while the network is down.
    priority: 'silent',
  })
}

// ─── Public client ────────────────────────────────────────────────────────────

export const spacetimedbClient: SpacetimeDBClient = {
  get connection() {
    return connection
  },
  connect,
  disconnect,
  call,
}

export { tables }
