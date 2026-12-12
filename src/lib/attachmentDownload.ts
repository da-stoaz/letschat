import { isDesktopTauriRuntime, tauriCommands } from './tauri'
import { toast } from 'sonner'

const MAX_DOWNLOAD_RETRIES = 6

export type AttachmentDownloadOptions = {
  url: string
  fileName: string
  onProgress?: (fraction: number | null) => void
  onCancelReady?: (cancel: () => Promise<void>) => void
}

function createDownloadOperationId(fileName: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `${fileName}-${Date.now()}-${Math.random().toString(36).slice(2)}`
}

function triggerBrowserDownload(blob: Blob, fileName: string): void {
  const objectUrl = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = objectUrl
  anchor.download = fileName
  anchor.rel = 'noopener noreferrer'
  anchor.style.display = 'none'
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  window.setTimeout(() => URL.revokeObjectURL(objectUrl), 0)
}

async function downloadForWeb({
  url,
  fileName,
  onProgress,
  onCancelReady,
}: AttachmentDownloadOptions): Promise<void> {
  const abortController = new AbortController()
  onCancelReady?.(async () => {
    abortController.abort()
  })
  const cancelled = (error: unknown) => abortController.signal.aborted || (error as Error | null)?.name === 'AbortError'

  const chunks: ArrayBuffer[] = []
  let receivedBytes = 0
  let totalBytes: number | null = null
  let failures = 0

  // A dropped connection continues from the bytes already received (a Range
  // request) instead of starting over, like the desktop download.
  while (true) {
    if (failures > MAX_DOWNLOAD_RETRIES) throw new Error('Download failed: the connection kept dropping.')
    if (failures > 0) await new Promise((resolve) => setTimeout(resolve, 1000 * 2 ** Math.min(failures, 4)))
    abortController.signal.throwIfAborted()

    let response: Response
    try {
      response = await fetch(url, {
        signal: abortController.signal,
        headers: receivedBytes > 0 ? { Range: `bytes=${receivedBytes}-` } : undefined,
      })
    } catch (error) {
      if (cancelled(error)) throw error
      failures += 1
      continue
    }
    if (response.status !== 206 || receivedBytes === 0) {
      if (!response.ok) throw new Error(`Download failed (${response.status}).`)
      // A full body: the first request, or a server that ignored Range.
      chunks.length = 0
      receivedBytes = 0
      const contentLength = Number(response.headers.get('content-length'))
      totalBytes = Number.isFinite(contentLength) && contentLength > 0 ? contentLength : null
    }
    if (!response.body) {
      chunks.push(await response.arrayBuffer())
      break
    }

    const reader = response.body.getReader()
    let dropped = false
    while (true) {
      let next: ReadableStreamReadResult<Uint8Array>
      try {
        next = await reader.read()
      } catch (error) {
        if (cancelled(error)) throw error
        dropped = true
        break
      }
      if (next.done) break
      const chunkBuffer = new ArrayBuffer(next.value.byteLength)
      new Uint8Array(chunkBuffer).set(next.value)
      chunks.push(chunkBuffer)
      receivedBytes += next.value.byteLength
      failures = 0
      onProgress?.(totalBytes ? Math.min(1, receivedBytes / totalBytes) : null)
    }
    // A body that ended early without an error also resumes.
    if (totalBytes === null ? dropped : receivedBytes < totalBytes) {
      failures += 1
      continue
    }
    break
  }

  const blob = new Blob(chunks)
  onProgress?.(1)
  triggerBrowserDownload(blob, fileName)
}

async function downloadForTauri({
  url,
  fileName,
  onProgress,
  onCancelReady,
}: AttachmentDownloadOptions): Promise<void> {
  const operationId = createDownloadOperationId(fileName)
  onCancelReady?.(async () => {
    await tauriCommands.cancelAttachmentDownload(operationId)
  })

  const unlisten = await tauriCommands.onAttachmentDownloadProgress((event) => {
    if (event.operationId !== operationId) return
    if (event.totalBytes && event.totalBytes > 0) {
      onProgress?.(Math.min(1, event.bytesDownloaded / event.totalBytes))
    } else if (event.completed) {
      onProgress?.(1)
    } else {
      onProgress?.(null)
    }
  })

  try {
    await tauriCommands.saveAttachmentFile(url, fileName, operationId)
  } finally {
    unlisten()
  }
}

export async function downloadAttachment(options: AttachmentDownloadOptions): Promise<void> {
  try {
    if (isDesktopTauriRuntime()) {
      await downloadForTauri(options)
      return
    }
    await downloadForWeb(options)
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') return
    toast.error(`Could not save ${options.fileName}`, { description: 'Please try Save again.' })
    throw error
  }
}
