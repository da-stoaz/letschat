import { requireCurrentCompatibility, connectionKey, CompatibilityError } from './compatibility'
import type { Identity } from '../types/domain'
import { AUTH_SESSION_KEY, useServerConfigStore } from '../stores/serverConfigStore'
import { startConfirmationCooldown } from '../features/auth/confirmationCooldown'

const AUTH_REQUEST_TIMEOUT_MS = 12000
const authRequestsInFlight = new Set<string>()
const authRetryAt = new Map<string, number>()


function getNetworkErrorDetails(error: unknown): string {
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

export interface AuthFrameworkToken {
  token_id: string
  user_id: string
  access_token: string
  token_type?: string | null
  subject?: string | null
  issuer?: string | null
  refresh_token?: string | null
  issued_at: string
  expires_at: string
  scopes: string[]
  auth_method: string
  client_id?: string | null
  user_profile?: unknown
  permissions: string[]
  roles: string[]
  metadata: Record<string, unknown>
}

export interface AuthServiceResponse {
  username: string
  displayName: string
  spacetimeToken: string
  spacetimeIdentity: Identity
  sessionToken: AuthFrameworkToken
}

type RegisterPayload = {
  username: string
  displayName: string
  password: string
  email: string
}

/**
 * Result of `/auth/register`. When email confirmation is required the account
 * is created but not yet usable — `status` is `pending_email_verification` and
 * no session is issued; otherwise `status` is `active` and `auth` is populated.
 * `identity` is the account's deterministic SpacetimeDB identity, returned even
 * in the pending case so the confirm-email poll can locate the account.
 */
export interface RegisterResult {
  status: 'active' | 'pending_email_verification'
  auth: AuthServiceResponse | null
  email: string | null
  identity: string | null
}

type LinkPayload = {
  username: string
  displayName: string
  password: string
  // The existing-account (change-password) path is gated on the caller's active
  // app session, not a SpacetimeDB-identity match.
  sessionToken: AuthFrameworkToken
}

type LoginPayload = {
  username: string
  password: string
}

type LivekitTokenPayload = {
  room: string
  identity: Identity
  sessionToken: AuthFrameworkToken
}

/**
 * core-api's password rule (Validation.ValidatePassword), mirrored so a form
 * can say so before the round trip. The server still enforces it.
 */
export const PASSWORD_MIN_LENGTH = 8
export const PASSWORD_MAX_LENGTH = 128

export function passwordLengthError(password: string): string | null {
  if (password.length < PASSWORD_MIN_LENGTH) return `Password must be at least ${PASSWORD_MIN_LENGTH} characters.`
  if (password.length > PASSWORD_MAX_LENGTH) return `Password must be at most ${PASSWORD_MAX_LENGTH} characters.`
  return null
}

/**
 * Where the upload is going. core-api bakes it into the storage key, and that
 * key is what decides who may later fetch the object — channel members, the two
 * DM parties, current group members, anyone (avatar), whoever can see the space (icon).
 */
export type UploadScope =
  | { kind: 'channel'; channelId: number }
  | { kind: 'dm'; partner: string }
  | { kind: 'group'; groupId: number }
  | { kind: 'avatar' }
  | { kind: 'icon'; serverId: number }

type UploadRequestPayload = {
  sessionToken: AuthFrameworkToken
  fileName: string
  fileSize: number
  mimeType: string
  scope: UploadScope
  supportsMultipart?: boolean
}

type UploadConfirmPayload = {
  sessionToken: AuthFrameworkToken
  uploadId: string
}

type DownloadUrlPayload = {
  sessionToken: AuthFrameworkToken
  storageKey: string
}

type DownloadUrlsPayload = {
  sessionToken: AuthFrameworkToken
  storageKeys: string[]
}

type RenewSessionPayload = {
  spacetimeToken: string
}

export interface UploadRequestResponse {
  uploadId: string
  uploadUrl: string | null
  expiresIn: number
  mode?: 'single' | 'multipart'
  partSizeBytes?: number | null
  partCount?: number | null
}

export interface UploadStatusResponse { completedParts: number[] }
export interface UploadPartUrlResponse { url: string; expiresIn: number }

export interface UploadConfirmResponse {
  storageKey: string
  fileName: string
  fileSize: number
  mimeType: string
}

export interface DownloadUrlResponse {
  url: string
  expiresIn: number
}

export interface DownloadUrlBatchItem {
  storageKey: string
  url: string
  expiresIn: number
}

export interface DownloadUrlsResponse {
  items: DownloadUrlBatchItem[]
}

async function postJson<TResponse, TPayload extends Record<string, unknown>>(
  path: string,
  payload: TPayload,
): Promise<TResponse> {
  const key = `${useServerConfigStore.getState().config?.authServiceUrl}${path}`
  const guarded = /^\/auth\/(login|register|link|change-password|correct-registration-email|forgot-password|resend-confirmation)$/.test(path)
  if (guarded) {
    const wait = Math.ceil(((authRetryAt.get(key) ?? 0) - Date.now()) / 1000)
    if (wait > 0) throw new Error(`Too many requests. Please wait ${wait} seconds.`)
    if (authRequestsInFlight.has(key)) throw new Error('A request is already in progress. Please wait.')
    authRequestsInFlight.add(key)
  }
  try {
    return await sendJson<TResponse, TPayload>(path, payload, guarded ? key : undefined)
  } finally {
    if (guarded) authRequestsInFlight.delete(key)
  }
}

async function sendJson<TResponse, TPayload extends Record<string, unknown>>(
  path: string,
  payload: TPayload,
  rateLimitKey?: string,
): Promise<TResponse> {
  const startsSession = /^\/auth\/(login|register|link|verify|renew-session)$/.test(path)
  const admitted = await requireCurrentCompatibility(startsSession)
  const selected = useServerConfigStore.getState().config
  if (!selected || connectionKey(selected) !== admitted) throw new CompatibilityError('The selected server changed.')
  const AUTH_SERVICE_URL = selected.authServiceUrl
  if (!AUTH_SERVICE_URL) {
    throw new Error('Server not configured. Please complete setup first.')
  }

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), AUTH_REQUEST_TIMEOUT_MS)
  let response: Response
  try {
    response = await fetch(`${AUTH_SERVICE_URL}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    })
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') {
      throw new Error(
        `core-api request timed out after ${AUTH_REQUEST_TIMEOUT_MS / 1000}s. Ensure core-api is running at ${AUTH_SERVICE_URL}.`,
        { cause: error },
      )
    }
    const details = getNetworkErrorDetails(error)
    throw new Error(
      `Could not reach core-api at ${AUTH_SERVICE_URL} (${details}). Check core-api status.`,
      { cause: error },
    )
  } finally {
    clearTimeout(timeout)
  }

  const current = useServerConfigStore.getState().config
  if (!current || connectionKey(current) !== admitted) throw new CompatibilityError('The selected server changed.')

  if (!response.ok) {
    if (response.status === 429 && rateLimitKey) {
      const header = response.headers.get('Retry-After')
      const seconds = header && /^\d+$/.test(header) ? Number(header)
        : header ? (Date.parse(header) - Date.now()) / 1000 : 60
      authRetryAt.set(rateLimitKey, Date.now() + Math.max(1, Number.isFinite(seconds) ? seconds : 60) * 1000)
    }
    const fallback = `Request failed (${response.status})`
    const errorBody = (await response.json().catch(() => null)) as { error?: string } | null
    throw new Error(errorBody?.error ?? fallback)
  }

  // 204 has no body — parsing it as JSON would turn a success into an error.
  if (response.status === 204) return undefined as TResponse

  const result = (await response.json()) as TResponse
  const active = useServerConfigStore.getState().config
  if (!active || connectionKey(active) !== admitted) throw new CompatibilityError('The selected server changed.')
  return result
}

export async function authServiceRegister(payload: RegisterPayload): Promise<RegisterResult> {
  const result = await postJson<RegisterResult, RegisterPayload>('/auth/register', payload)
  if (result.status === 'pending_email_verification') startConfirmationCooldown(payload.username, true)
  // Only an `active` registration yields a usable session to persist.
  if (result.status === 'active' && result.auth) {
    setStoredAuthSessionToken(result.auth.sessionToken)
  }
  return result
}

/**
 * Re-sends the confirmation email. Identify the account by `email` (the
 * post-registration screen) or `username` (the blocked-login screen, which only
 * knows the username the user typed). The server answers generically.
 */
export async function authServiceResendConfirmation(
  payload: { email: string } | { username: string },
): Promise<void> {
  await postJson<{ status: string; message: string }, Record<string, string>>(
    '/auth/resend-confirmation',
    payload,
  )
}

export function authServiceCorrectRegistrationEmail(payload: { username: string; password: string; email: string }) {
  return postJson<{ email: string; confirmationSent: boolean }, typeof payload>(
    '/auth/correct-registration-email', payload,
  )
}

/**
 * Starts the password-reset flow. The server mails a tokenised link (opened in
 * a browser) and always responds generically, so this resolves regardless of
 * whether the address has an account — never surface a "no such user" error.
 */
export async function authServiceForgotPassword(email: string): Promise<void> {
  await postJson<{ status: string; message: string }, { email: string }>(
    '/auth/forgot-password',
    { email },
  )
}

/**
 * Polls an account's lifecycle status so the "confirm your email" screen can
 * advance once the user confirms. Returns one of:
 * `registered` | `email_verified` | `active` | `disabled` | `rejected` | `unknown`.
 */
export async function authServiceRegistrationStatus(
  username: string,
  spacetimeIdentity: string,
): Promise<string> {
  const result = await postJson<{ status: string }, { username: string; spacetimeIdentity: string }>(
    '/auth/registration-status',
    { username, spacetimeIdentity },
  )
  return result.status
}

export async function authServiceLink(payload: LinkPayload): Promise<AuthServiceResponse> {
  const result = await postJson<AuthServiceResponse, LinkPayload>('/auth/link', payload)
  setStoredAuthSessionToken(result.sessionToken)
  return result
}

export async function authServiceLogin(payload: LoginPayload): Promise<AuthServiceResponse> {
  const result = await postJson<AuthServiceResponse, LoginPayload>('/auth/login', payload)
  setStoredAuthSessionToken(result.sessionToken)
  return result
}

export async function authServiceGenerateLivekitToken(payload: LivekitTokenPayload): Promise<string> {
  const result = await postJson<{ token: string }, LivekitTokenPayload>('/livekit/token', payload)
  return result.token
}

export async function authServiceUploadRequest(payload: UploadRequestPayload): Promise<UploadRequestResponse> {
  return postJson<UploadRequestResponse, UploadRequestPayload>('/uploads/request', payload)
}

export async function authServiceUploadConfirm(payload: UploadConfirmPayload): Promise<UploadConfirmResponse> {
  return postJson<UploadConfirmResponse, UploadConfirmPayload>('/uploads/confirm', payload)
}

export async function authServiceUploadPartUrl(payload: UploadConfirmPayload & { partNumber: number }): Promise<UploadPartUrlResponse> {
  return postJson<UploadPartUrlResponse, typeof payload>('/uploads/part-url', payload)
}

export async function authServiceUploadStatus(payload: UploadConfirmPayload): Promise<UploadStatusResponse> {
  return postJson<UploadStatusResponse, UploadConfirmPayload>('/uploads/status', payload)
}

export async function authServiceUploadAbort(payload: UploadConfirmPayload): Promise<void> {
  await postJson<unknown, UploadConfirmPayload>('/uploads/abort', payload)
}

export type UploadQuotaResponse = {
  utcDate: string
  dailyLimitBytes: number
  dailyChargedBytes: number
  dailyReservedBytes: number
  userStoredLimitBytes: number
  /** Null while core-api is still counting stored files. */
  userStoredAndPendingBytes: number | null
  instanceStoredLimitBytes: number
}

export async function authServiceUploadQuota(payload: { sessionToken: AuthFrameworkToken }): Promise<UploadQuotaResponse> {
  return postJson<UploadQuotaResponse, typeof payload>('/uploads/quota', payload)
}

/** `bytes` includes a video's playback copy. */
export type MyUpload = { storageKey: string; fileName: string; bytes: number; mimeType: string; confirmedAt: number }

export async function authServiceMyUploads(payload: { sessionToken: AuthFrameworkToken }): Promise<{ files: MyUpload[] }> {
  return postJson<{ files: MyUpload[] }, typeof payload>('/uploads/mine', payload)
}

export async function authServiceDeleteUpload(payload: { sessionToken: AuthFrameworkToken; storageKey: string }): Promise<void> {
  await postJson<unknown, typeof payload>('/uploads/delete', payload)
}

export type SpaceStorageResponse = { usedBytes: number | null; limitBytes: number }

export async function authServiceSpaceStorage(payload: { sessionToken: AuthFrameworkToken; serverId: number }): Promise<SpaceStorageResponse> {
  return postJson<SpaceStorageResponse, typeof payload>('/uploads/space-usage', payload)
}

export async function authServiceDownloadUrl(payload: DownloadUrlPayload): Promise<DownloadUrlResponse> {
  return postJson<DownloadUrlResponse, DownloadUrlPayload>('/uploads/download-url', payload)
}

export async function authServiceDownloadUrls(payload: DownloadUrlsPayload): Promise<DownloadUrlsResponse> {
  return postJson<DownloadUrlsResponse, DownloadUrlsPayload>('/uploads/download-urls', payload)
}

export type VideoPlaybackResponse = {
  state: 'ready' | 'processing' | 'unavailable'
  manifestPath: string | null
  expiresIn: number
}

export async function authServiceVideoPlayback(payload: DownloadUrlPayload): Promise<VideoPlaybackResponse & { url: string | null }> {
  const base = useServerConfigStore.getState().config?.authServiceUrl
  const response = await postJson<VideoPlaybackResponse, DownloadUrlPayload>('/uploads/video-playback', payload)
  return { ...response, url: response.manifestPath && base ? new URL(response.manifestPath, base).href : null }
}

export async function authServiceRenewSession(payload: RenewSessionPayload): Promise<AuthFrameworkToken> {
  const result = await postJson<{ sessionToken: AuthFrameworkToken }, RenewSessionPayload>('/auth/renew-session', payload)
  setStoredAuthSessionToken(result.sessionToken)
  return result.sessionToken
}

export async function authServiceVerify(): Promise<boolean> {
  const token = getStoredAuthSessionToken()
  if (!token) return false

  const result = await postJson<{ valid: boolean }, { sessionToken: AuthFrameworkToken }>('/auth/verify', {
    sessionToken: token,
  })
  return Boolean(result.valid)
}

/**
 * Changes the password, verifying the current one. Prefer this over
 * {@link authServiceLink}, which resets without checking.
 */
export async function authServiceChangePassword(payload: {
  currentPassword: string
  newPassword: string
}): Promise<void> {
  const sessionToken = getStoredAuthSessionToken()
  if (!sessionToken) throw new Error('No active sign-in session found.')

  // Returns nothing: the change revokes every session issued under the old
  // password, this device's included, and the caller signs in again rather than
  // being handed a replacement here. See `changePassword` in spacetimedb/auth.
  await postJson<void, { sessionToken: AuthFrameworkToken; currentPassword: string; newPassword: string }>(
    '/auth/change-password',
    { sessionToken, ...payload },
  )
}

/**
 * Starts an email change: the server mails a link to the new address and only
 * switches once it is opened. The current address keeps working until then.
 */
export async function authServiceChangeEmail(payload: { currentPassword: string; newEmail: string }): Promise<void> {
  const sessionToken = getStoredAuthSessionToken()
  if (!sessionToken) throw new Error('No active sign-in session found.')
  await postJson<void, { sessionToken: AuthFrameworkToken; currentPassword: string; newEmail: string }>(
    '/auth/change-email',
    { sessionToken, ...payload },
  )
}

export interface AccountDetails {
  username: string
  displayName: string
  email: string
  status: string
  emailConfirmed: boolean
  createdAt: string
}

/** The signed-in account's own details. `null` when there is no stored session. */
export async function authServiceAccount(): Promise<AccountDetails | null> {
  const token = getStoredAuthSessionToken()
  if (!token) return null

  return postJson<AccountDetails, { sessionToken: AuthFrameworkToken }>('/auth/account', {
    sessionToken: token,
  })
}

export function getStoredAuthSessionToken(): AuthFrameworkToken | null {
  const raw = localStorage.getItem(AUTH_SESSION_KEY)
  if (!raw) return null
  try {
    return JSON.parse(raw) as AuthFrameworkToken
  } catch {
    return null
  }
}

export function setStoredAuthSessionToken(token: AuthFrameworkToken): void {
  localStorage.setItem(AUTH_SESSION_KEY, JSON.stringify(token))
}

export function clearStoredAuthSessionToken(): void {
  localStorage.removeItem(AUTH_SESSION_KEY)
}
