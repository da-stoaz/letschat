import {
  authServiceUploadAbort, authServiceUploadConfirm, authServiceUploadPartUrl, authServiceUploadRequest,
  authServiceUploadStatus, type UploadRequestResponse, type UploadScope,
} from './authService'
import { withSessionTokenRetry } from './uploadSession'
import { queryClient } from './queryClient'
import type { ChatMessageAttachment } from '../types/attachments'

export { clearSignedDownloadUrlCache, getSignedDownloadUrl, getSignedDownloadUrls } from './downloadUrls'
export type { UploadScope } from './authService'

const DEFAULT_MIME_TYPE = 'application/octet-stream'
// A part finishing within FAST_PART_MS earns one more part in flight, up to the max.
const MAX_PARALLEL_PARTS = 4
const FAST_PART_MS = 15_000
type UploadSession = { scope: string; request: UploadRequestResponse; expiresAt: number }
const activeUploads = new WeakMap<File, UploadSession & { uploaded: boolean }>()

// A multipart session lives 2 h on the server and belongs to the account, so it
// outlasts the app. Remembering it lets the same file, attached again after a
// restart, continue from the parts already stored instead of starting over.
const RESUMABLE_KEY = 'letschat.resumableUploads'

function resumableKey(file: File, scope: string): string {
  return JSON.stringify([scope, file.name, file.size, file.lastModified])
}

function readResumable(): Record<string, UploadSession> {
  try {
    const all = JSON.parse(localStorage.getItem(RESUMABLE_KEY) ?? '{}') as Record<string, UploadSession>
    return Object.fromEntries(Object.entries(all).filter(([, session]) => session.expiresAt > Date.now()))
  } catch {
    return {}
  }
}

function rememberResumable(key: string, session: UploadSession | null): void {
  try {
    const all = readResumable()
    if (session) all[key] = session
    else delete all[key]
    localStorage.setItem(RESUMABLE_KEY, JSON.stringify(all))
  } catch { /* No storage: the session still resumes until the app closes. */ }
}

/** A remembered session for this file, if the server still has it for this account. */
async function restoreUpload(file: File, scope: string): Promise<(UploadSession & { uploaded: boolean }) | undefined> {
  const key = resumableKey(file, scope)
  const saved = readResumable()[key]
  if (!saved) return undefined
  try {
    await withSessionTokenRetry((sessionToken) =>
      authServiceUploadStatus({ sessionToken, uploadId: saved.request.uploadId }),
    )
    return { ...saved, uploaded: false }
  } catch {
    // Expired, confirmed elsewhere, or another account's: start a new one.
    rememberResumable(key, null)
    return undefined
  }
}

/** Explicitly release a multipart reservation when a queued file is removed. */
export async function cancelUpload(file: File): Promise<void> {
  const active = activeUploads.get(file)
  if (!active) return
  // Forget it before any await, so a new session for the same file isn't erased.
  rememberResumable(resumableKey(file, active.scope), null)
  try {
    await withSessionTokenRetry((sessionToken) =>
      authServiceUploadAbort({ sessionToken, uploadId: active.request.uploadId }),
    )
  } finally {
    if (activeUploads.get(file) === active) activeUploads.delete(file)
  }
}

const BLOCKED_MIME_PREFIXES = [
  'application/x-msdownload',
  'application/x-executable',
  'application/x-sh',
  'application/x-bat',
  'application/x-msdos-program',
  'application/x-dosexec',
]

type UploadStage = 'requesting' | 'uploading' | 'confirming' | 'done' | 'failed'
type UploadStageCallback = (file: File, stage: UploadStage) => void
export type UploadProgress = {
  loadedBytes: number
  totalBytes: number
  fraction: number
}
type UploadProgressCallback = (file: File, progress: UploadProgress) => void

function safeMimeType(file: File): string {
  const mimeType = file.type?.trim().toLowerCase()
  return mimeType.length > 0 ? mimeType : DEFAULT_MIME_TYPE
}

function buildUploadErrorMessage(fileName: string, error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return `${fileName}: ${error.message}`
  }
  return `${fileName}: Upload failed.`
}

export function isBlockedMimeType(mimeType: string): boolean {
  const normalized = mimeType.trim().toLowerCase()
  return BLOCKED_MIME_PREFIXES.some((prefix) => normalized.startsWith(prefix))
}

function storageHost(uploadUrl: string): string {
  try {
    return new URL(uploadUrl).host
  } catch {
    return 'the storage host'
  }
}

/**
 * MinIO reports failures as an XML body (`<Error><Code>…`). Surfacing that code
 * turns an opaque "failed (403)" into something actionable — SignatureDoesNotMatch
 * and AccessDenied have very different fixes.
 */
function storageErrorCode(responseText: string | null): string | null {
  const match = /<Code>([^<]+)<\/Code>/.exec(responseText ?? '')
  return match ? match[1] : null
}

class StorageFullError extends Error {}

async function uploadFileToStorage(
  body: Blob,
  uploadUrl: string,
  mimeType: string,
  onBytes?: (loaded: number) => void,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const request = new XMLHttpRequest()
    request.open('PUT', uploadUrl, true)
    request.setRequestHeader('Content-Type', mimeType)
    request.responseType = 'text'

    request.upload.onprogress = (event) => {
      if (!event.lengthComputable) return
      onBytes?.(Math.min(body.size, event.loaded))
    }

    request.onerror = () => {
      // A blocked CORS preflight and a dead socket are indistinguishable here —
      // XHR reports both as status 0 with no body. Name both causes rather than
      // failing with nothing anyone can act on: pinning MINIO_CORS_ALLOW_ORIGIN
      // to the web origin blocks the desktop app, whose origin is
      // tauri://localhost, and the upload then dies at the preflight.
      reject(
        new Error(
          `Storage upload failed — could not reach ${storageHost(uploadUrl)} (network error, or the storage host rejected the CORS preflight; check MINIO_CORS_ALLOW_ORIGIN).`,
        ),
      )
    }
    request.onabort = () => {
      reject(new Error('Storage upload was cancelled.'))
    }
    request.onload = () => {
      if (request.status >= 200 && request.status < 300) {
        onBytes?.(body.size)
        resolve()
        return
      }
      const code = storageErrorCode(request.responseText)
      if (request.status === 507 || code === 'XMinioStorageFull') {
        reject(new StorageFullError(
          'Object storage is full. Please contact the instance administrator or retry after space is freed.',
        ))
        return
      }
      reject(
        new Error(
          code
            ? `Storage upload failed (${request.status} ${code}) at ${storageHost(uploadUrl)}.`
            : `Storage upload failed (${request.status}) at ${storageHost(uploadUrl)}.`,
        ),
      )
    }

    request.send(body)
  })
}

function reportProgress(file: File, loaded: number, onProgress?: UploadProgressCallback): void {
  onProgress?.(file, {
    loadedBytes: loaded,
    totalBytes: file.size,
    fraction: Math.min(1, loaded / file.size),
  })
}

async function uploadMultipart(
  file: File,
  request: UploadRequestResponse,
  mimeType: string,
  onProgress?: UploadProgressCallback,
): Promise<void> {
  const partSize = request.partSizeBytes
  const partCount = request.partCount
  if (!partSize || !partCount || partSize <= 0 || partCount !== Math.ceil(file.size / partSize)) {
    throw new Error('Server returned invalid multipart upload parameters.')
  }
  const status = await withSessionTokenRetry((sessionToken) =>
    authServiceUploadStatus({ sessionToken, uploadId: request.uploadId }),
  )
  const completed = new Set(status.completedParts)
  let doneBytes = 0
  for (const number of completed) {
    if (number < 1 || number > partCount) throw new Error('Server returned an invalid uploaded part.')
    doneBytes += Math.min(partSize, file.size - (number - 1) * partSize)
  }
  reportProgress(file, doneBytes, onProgress)

  // WebKit (the Tauri webview) sends one XHR body at well under local disk or
  // MinIO speed and idles between requests, so a fast link needs several
  // parts in flight. On a slow link that only splits the same bandwidth and
  // stretches each part towards its URL expiry, so start with one part and
  // add more only while parts keep finishing quickly.
  const pending = Array.from({ length: partCount }, (_, index) => index + 1)
    .filter((number) => !completed.has(number))
  const inFlight = new Map<number, number>()
  const report = () => {
    let loaded = doneBytes
    for (const bytes of inFlight.values()) loaded += bytes
    reportProgress(file, loaded, onProgress)
  }
  let failure: unknown = null
  let limit = 1

  async function uploadPart(number: number): Promise<void> {
    const start = (number - 1) * partSize!
    const body = file.slice(start, Math.min(file.size, start + partSize!))
    let lastError: unknown
    for (let attempt = 0; attempt < 3 && failure === null; attempt += 1) {
      try {
        const { url } = await withSessionTokenRetry((sessionToken) =>
          authServiceUploadPartUrl({ sessionToken, uploadId: request.uploadId, partNumber: number }),
        )
        const startedAt = performance.now()
        await uploadFileToStorage(body, url, mimeType, (loaded) => {
          inFlight.set(number, loaded)
          report()
        })
        limit = performance.now() - startedAt < FAST_PART_MS
          ? Math.min(MAX_PARALLEL_PARTS, limit + 1)
          : Math.max(1, limit - 1)
        inFlight.delete(number)
        doneBytes += body.size
        report()
        return
      } catch (error) {
        inFlight.delete(number)
        limit = 1
        if (error instanceof StorageFullError) throw error
        lastError = error
      }
    }
    if (lastError) throw lastError
  }

  const active = new Set<Promise<void>>()
  while (failure === null && (pending.length > 0 || active.size > 0)) {
    while (failure === null && active.size < limit && pending.length > 0) {
      const task: Promise<void> = uploadPart(pending.shift()!)
        .catch((error: unknown) => { failure ??= error })
        .finally(() => active.delete(task))
      active.add(task)
    }
    if (active.size > 0) await Promise.race(active)
  }
  await Promise.all(active)
  if (failure !== null) throw failure
}

export async function uploadSingleFile(
  file: File,
  scope: UploadScope,
  onStage?: UploadStageCallback,
  onProgress?: UploadProgressCallback,
): Promise<ChatMessageAttachment> {
  const mimeType = safeMimeType(file)

  if (file.size <= 0) {
    throw new Error('File is empty.')
  }

  if (isBlockedMimeType(mimeType)) {
    throw new Error('This file type is not allowed.')
  }

  onStage?.(file, 'requesting')
  const scopeKey = JSON.stringify(scope)
  let active = activeUploads.get(file)
  if (active && (active.scope !== scopeKey || active.expiresAt <= Date.now())) {
    // The old session is either unusable or belongs to another storage scope.
    // Cleanup is best-effort; the server sweeper handles an outage.
    void cancelUpload(file).catch(() => undefined)
    activeUploads.delete(file)
    active = undefined
  }
  if (!active) {
    active = await restoreUpload(file, scopeKey)
    if (active) activeUploads.set(file, active)
  }
  if (!active) {
    const request = await withSessionTokenRetry((sessionToken) =>
      authServiceUploadRequest({
        sessionToken,
        fileName: file.name,
        fileSize: file.size,
        mimeType,
        scope,
        supportsMultipart: true,
      }),
    )
    active = { scope: scopeKey, request, expiresAt: Date.now() + request.expiresIn * 1000 - 10_000, uploaded: false }
    if (request.mode === 'multipart') {
      activeUploads.set(file, active)
      rememberResumable(resumableKey(file, scopeKey), { scope: scopeKey, request, expiresAt: active.expiresAt })
    }
  }
  const request = active.request

  onStage?.(file, 'uploading')
  if (!active.uploaded) {
    if (request.mode === 'multipart') {
      await uploadMultipart(file, request, mimeType, onProgress)
    } else {
      if (!request.uploadUrl) throw new Error('Server did not return an upload URL.')
      reportProgress(file, 0, onProgress)
      try {
        await uploadFileToStorage(file, request.uploadUrl, mimeType, (loaded) =>
          reportProgress(file, loaded, onProgress),
        )
      } catch (error) {
        // Single PUT has no resumable session. Release its quota reservation
        // now; the sweeper retains/retries it if storage abort is unavailable.
        try {
          await withSessionTokenRetry((sessionToken) =>
            authServiceUploadAbort({ sessionToken, uploadId: request.uploadId }),
          )
        } catch { /* The pending row stays tracked for the expiry sweeper. */ }
        throw error
      }
    }
    active.uploaded = true
  }

  onStage?.(file, 'confirming')
  const confirmed = await withSessionTokenRetry((sessionToken) =>
    authServiceUploadConfirm({
      sessionToken,
      uploadId: request.uploadId,
    }),
  )
  activeUploads.delete(file)
  rememberResumable(resumableKey(file, scopeKey), null)
  onStage?.(file, 'done')
  // Storage usage changed: the warning banner and Storage views re-check.
  void queryClient.invalidateQueries({ queryKey: ['upload-quota'] })
  void queryClient.invalidateQueries({ queryKey: ['space-storage'] })

  return {
    storageKey: confirmed.storageKey,
    fileName: confirmed.fileName,
    fileSize: confirmed.fileSize,
    mimeType: confirmed.mimeType,
  }
}

export async function uploadFiles(
  files: File[],
  scope: UploadScope,
  onStage?: UploadStageCallback,
  onProgress?: UploadProgressCallback,
): Promise<ChatMessageAttachment[]> {
  const uploaded: ChatMessageAttachment[] = []

  for (const file of files) {
    try {
      const next = await uploadSingleFile(file, scope, onStage, onProgress)
      uploaded.push(next)
    } catch (error) {
      onStage?.(file, 'failed')
      throw new Error(buildUploadErrorMessage(file.name, error), { cause: error })
    }
  }

  return uploaded
}
