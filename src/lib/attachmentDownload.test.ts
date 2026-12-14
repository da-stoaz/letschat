import { afterEach, expect, it, vi } from 'vitest'
import { toast } from 'sonner'
import { downloadAttachment } from './attachmentDownload'

vi.mock('./tauri', () => ({ isDesktopTauriRuntime: () => false }))
vi.mock('sonner', () => ({ toast: { error: vi.fn() } }))
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks() })

it('reports a failed file by name while allowing the caller to reset and retry', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 503 }))
  await expect(downloadAttachment({ url: '/file', fileName: 'photo.jpg' })).rejects.toThrow('503')
  expect(toast.error).toHaveBeenCalledWith('Could not save photo.jpg', expect.any(Object))
})

it('does not present intentional cancellation as a download failure', async () => {
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new DOMException('Cancelled', 'AbortError')))
  await downloadAttachment({ url: '/file', fileName: 'photo.jpg' })
  expect(toast.error).not.toHaveBeenCalled()
})

it('continues a dropped download from the bytes already received', async () => {
  vi.useFakeTimers()
  const saved: Blob[] = []
  vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: (blob: Blob) => { saved.push(blob); return 'blob:x' }, revokeObjectURL: () => {} }))
  const bytes = (text: string) => new TextEncoder().encode(text)
  const fetchMock = vi.fn()
    // Promises 10 bytes, delivers 4, then the connection drops.
    .mockResolvedValueOnce(new Response(new ReadableStream({
      start(controller) { controller.enqueue(bytes('0123')) },
      pull(controller) { controller.error(new TypeError('network')) },
    }), { headers: { 'content-length': '10' } }))
    .mockResolvedValueOnce(new Response(bytes('456789'), { status: 206 }))
  vi.stubGlobal('fetch', fetchMock)
  vi.stubGlobal('window', globalThis)
  vi.stubGlobal('document', { createElement: () => ({ style: {}, click() {}, remove() {} }), body: { appendChild() {} } })

  const done = downloadAttachment({ url: '/file', fileName: 'big.bin' })
  await vi.runAllTimersAsync()
  await done
  vi.useRealTimers()

  expect(fetchMock.mock.calls[1][1].headers).toEqual({ Range: 'bytes=4-' })
  expect(await saved[0].text()).toBe('0123456789')
})
