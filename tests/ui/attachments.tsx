import './noise-filter-storage'
import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { MessageAttachmentList } from '../../src/features/chat/MessageAttachmentList'
import { Button } from '../../src/components/ui/button'
import { connectionKey, useCompatibilityStore } from '../../src/lib/compatibility'
import { setStoredAuthSessionToken } from '../../src/lib/authService'
import { useServerConfigStore, type ServerConfig } from '../../src/stores/serverConfigStore'
import type { ChatMessageAttachment } from '../../src/types/attachments'
import '../../src/index.css'

// Simulated file storage; no backend. `?loading` never answers, `?light` is the light theme.
const params = new URLSearchParams(location.search)
document.documentElement.classList.toggle('dark', !params.has('light'))
let online = false
const picture = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="640" height="400"><rect width="640" height="400" fill="teal"/><circle cx="320" cy="200" r="120" fill="gold"/></svg>')}`
const realFetch = window.fetch
window.fetch = async (input, init) => {
  if (!String(input).endsWith('/uploads/download-urls')) return realFetch(input, init)
  if (params.has('loading')) return new Promise<Response>(() => {})
  const { storageKeys } = JSON.parse(String(init?.body)) as { storageKeys: string[] }
  return Response.json({ items: storageKeys.map(storageKey => ({ storageKey, expiresIn: 3600, url: online ? picture : `data:image/png,offline-${storageKey}` })) })
}
const config = { authServiceUrl: 'http://localhost:1', spacetimedbUri: 'ws://localhost:1', spacetimedbDatabase: 'x', livekitUrl: 'ws://localhost:1' } as ServerConfig
useServerConfigStore.setState({ config })
useCompatibilityStore.setState({ admittedKey: connectionKey(config) })
setStoredAuthSessionToken({ expires_at: new Date(Date.now() + 3_600_000).toISOString() } as Parameters<typeof setStoredAuthSessionToken>[0])

const image = (id: string, fileName: string): ChatMessageAttachment => ({ storageKey: `uploads/${id}`, fileName, fileSize: 1000, mimeType: 'image/png' })
const grid = ['Group 1.png', 'Group 1.svg', 'Group 1@2x.png', 'A very long file name that has to be cut off somewhere.png'].map((name, i) => image(`g${i}`, name))
const single = [image('s', 'Holiday.png')]

export function Fixture() {
  const [isOnline, setOnline] = useState(online)
  return <main className="space-y-4 p-4">
    <Button onClick={() => { online = !online; setOnline(online) }}>Storage is {isOnline ? 'online' : 'offline'}</Button>
    <div className="flex flex-wrap items-start gap-6">
      <div className="w-[28rem] max-w-full"><MessageAttachmentList messageKey="grid" attachments={grid} /></div>
      <div className="w-72"><MessageAttachmentList messageKey="phone" attachments={grid.slice(0, 3)} /></div>
      <MessageAttachmentList messageKey="single" attachments={single} />
    </div>
  </main>
}
createRoot(document.getElementById('root')!).render(<Fixture />)
