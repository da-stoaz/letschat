import { CopyButton } from '@/components/CopyButton'
import { useEffect, useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { QRCodeSVG } from 'qrcode.react'
import { reducers } from '../lib/spacetimedb'
import { useInvitesStore } from '../stores/invitesStore'
import { useServersStore } from '../stores/serversStore'
import { useMembersStore } from '../stores/membersStore'
import { useDmServerInvitesStore } from '../stores/dmServerInvitesStore'
import { useUsersStore } from '../stores/usersStore'
import { useConnectionStore } from '../stores/connectionStore'
import { useFriendsStore } from '../stores/friendsStore'
import { useSpaceStanding } from '../hooks/useSpaceStanding'
import { canInviteUsers } from '../lib/permissions'
import { isHostedWebBuild } from '../lib/tauri'
import { fetchWellKnown } from '../lib/discovery'
import { useServerConfigStore } from '../stores/serverConfigStore'
import { userInitials } from '../layouts/app-layout/helpers'
import { DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar'
import { Label } from '@/components/ui/label'
import { Input } from '@/components/ui/input'
import { Button } from '@/components/ui/button'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { ScrollArea } from '@/components/ui/scroll-area'
import { toast } from 'sonner'
import { CheckIcon, ChevronRightIcon, QrCodeIcon, SearchIcon, Trash2Icon } from 'lucide-react'
import type { Invite } from '../types/domain'

const EMPTY: never[] = []
const key = (identity: string) => identity.trim().toLowerCase()

/**
 * Base for invite links (`<base>/<token>`). Instances that advertise `invite` in
 * discovery serve the link from core-api, which renders the link-preview card
 * and hands off to the app or browser. Older instances fall back to the hosted
 * web client's own /invite route. Null when neither exists: no URL would work.
 */
function useInviteBaseUrl(): string | null {
  const hosted = isHostedWebBuild()
  const authUrl = useServerConfigStore((s) => s.config?.authServiceUrl)
  const { data } = useQuery({
    queryKey: ['well-known', authUrl],
    queryFn: () => fetchWellKnown(authUrl!),
    enabled: !!authUrl,
    staleTime: Infinity,
  })
  const http = (url: unknown) => typeof url === 'string' && /^https?:\/\//.test(url) ? url.replace(/\/+$/, '') : null
  const invite = http(data?.invite)
  if (invite) return invite
  if (hosted) return `${window.location.origin}/invite`
  const web = http(data?.web)
  return web ? `${web}/invite` : null
}

const EXPIRY_OPTIONS = [
  { label: '30 minutes', value: 30 * 60 },
  { label: '1 hour', value: 60 * 60 },
  { label: '6 hours', value: 6 * 60 * 60 },
  { label: '12 hours', value: 12 * 60 * 60 },
  { label: '1 day', value: 24 * 60 * 60 },
  { label: '3 days', value: 3 * 24 * 60 * 60 },
  { label: '7 days', value: 7 * 24 * 60 * 60 },
  { label: '30 days', value: 30 * 24 * 60 * 60 },
  { label: 'Never', value: undefined as number | undefined },
] as const
const expiryKey = (value: number | undefined) => (value == null ? 'never' : String(value))

/** Subscribes to a ticking timestamp so render stays pure (no Date.now() in JSX). */
function useNow(intervalMs = 30_000): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), intervalMs)
    return () => clearInterval(id)
  }, [intervalMs])
  return now
}

const DAY_MS = 24 * 60 * 60 * 1000

/** "Expires in 6d 23h", or "Never expires" for the server's 100-year "never". */
function describeExpiry(expiresAt: string, now: number): string {
  const remaining = new Date(expiresAt).getTime() - now
  if (remaining <= 0) return 'Expired'
  if (remaining > 3650 * DAY_MS) return 'Never expires'
  const days = Math.floor(remaining / DAY_MS)
  const hours = Math.floor((remaining % DAY_MS) / (60 * 60 * 1000))
  const minutes = Math.floor((remaining % (60 * 60 * 1000)) / (60 * 1000))
  if (days > 0) return `Expires in ${days}d ${hours}h`
  if (hours > 0) return `Expires in ${hours}h ${minutes}m`
  return `Expires in ${Math.max(1, minutes)}m`
}

function describeUses(invite: Invite): string {
  if (invite.maxUses == null) return invite.useCount === 1 ? 'Used once' : `Used ${invite.useCount} times`
  return `${invite.useCount} of ${invite.maxUses} uses`
}

function isActive(invite: Invite, now: number): boolean {
  return new Date(invite.expiresAt).getTime() > now && (invite.maxUses == null || invite.useCount < invite.maxUses)
}

function PersonRow({ label, username, avatarUrl, state, onInvite }: {
  label: string
  username: string
  avatarUrl: string | null
  state: 'idle' | 'sending' | 'invited'
  onInvite: () => void
}) {
  return (
    <li className="flex items-center gap-3 rounded-lg px-2 py-1.5 hover:bg-muted/40">
      <Avatar className="size-8 rounded-full">
        {avatarUrl ? <AvatarImage src={avatarUrl} alt={label} /> : null}
        <AvatarFallback className="rounded-full bg-primary/10 text-[10px]">{userInitials(label)}</AvatarFallback>
      </Avatar>
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium">{label}</p>
        <p className="truncate text-xs text-muted-foreground">@{username}</p>
      </div>
      {state === 'invited' ? (
        <span className="inline-flex items-center gap-1 px-2 text-xs text-muted-foreground"><CheckIcon className="size-3.5" />Invited</span>
      ) : (
        <Button type="button" size="sm" variant="secondary" disabled={state === 'sending'} onClick={onInvite}>
          {state === 'sending' ? 'Inviting…' : 'Invite'}
        </Button>
      )}
    </li>
  )
}

function LinkSettings({ expirySeconds, maxUses, onExpiryChange, onMaxUsesChange }: {
  expirySeconds: number | undefined
  maxUses: number | ''
  onExpiryChange: (value: number | undefined) => void
  onMaxUsesChange: (value: number | '') => void
}) {
  return (
    <div className="grid grid-cols-2 gap-3">
      <div className="space-y-1.5">
        <Label htmlFor="invite-expiry" className="text-xs">Expires after</Label>
        <Select
          value={expiryKey(expirySeconds)}
          onValueChange={(value) => onExpiryChange(EXPIRY_OPTIONS.find((opt) => expiryKey(opt.value) === value)?.value)}
        >
          <SelectTrigger id="invite-expiry" className="w-full">
            <SelectValue>{EXPIRY_OPTIONS.find((opt) => expiryKey(opt.value) === expiryKey(expirySeconds))?.label}</SelectValue>
          </SelectTrigger>
          <SelectContent>
            {EXPIRY_OPTIONS.map((opt) => <SelectItem key={opt.label} value={expiryKey(opt.value)}>{opt.label}</SelectItem>)}
          </SelectContent>
        </Select>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="invite-max-uses" className="text-xs">Max uses</Label>
        <Input
          id="invite-max-uses"
          type="number"
          min={1}
          placeholder="No limit"
          value={maxUses}
          onChange={(event) => onMaxUsesChange(event.target.value === '' ? '' : Math.max(1, Number(event.target.value)))}
        />
      </div>
    </div>
  )
}

export function InviteModal({ serverId, onClose }: { serverId: number; onClose: () => void }) {
  const now = useNow()
  const inviteBaseUrl = useInviteBaseUrl()
  const server = useServersStore((s) => s.servers.find((sv) => sv.id === serverId) ?? null)
  const standing = useSpaceStanding(serverId)
  const selfIdentity = useConnectionStore((s) => s.identity)
  const invites = useInvitesStore((s) => s.invitesByServer[serverId] ?? EMPTY)
  const dmInvites = useDmServerInvitesStore((s) => s.invites)
  const members = useMembersStore((s) => s.membersByServer[serverId] ?? EMPTY)
  const usersByIdentity = useUsersStore((s) => s.byIdentity)
  const friends = useFriendsStore((s) => s.friends)

  const [query, setQuery] = useState('')
  const [sending, setSending] = useState<Set<string>>(() => new Set())
  const [expirySeconds, setExpirySeconds] = useState<number | undefined>(7 * 24 * 60 * 60)
  const [maxUses, setMaxUses] = useState<number | ''>('')
  const [editingLink, setEditingLink] = useState(false)
  const [creating, setCreating] = useState(false)
  // Links that existed before the last "create": the one not in it is the new link to show.
  const [tokensBeforeCreate, setTokensBeforeCreate] = useState<Set<string> | null>(null)
  const [qrToken, setQrToken] = useState<string | null>(null)

  const canInvite = server !== null && canInviteUsers(standing, server.invitePolicy)

  useEffect(() => {
    void reducers.cleanupExpiredInvites()
  }, [serverId])

  // Direct invites travel with a single-use invite bound to the recipient;
  // shareable links are the unbound ones.
  const links = useMemo(() => invites.filter((invite) => invite.allowedUsernames.length === 0), [invites])
  const activeLinks = links.filter((invite) => isActive(invite, now))
  const shownLink = (tokensBeforeCreate && activeLinks.find((invite) => !tokensBeforeCreate.has(invite.token)))
    || [...activeLinks].sort((a, b) => Date.parse(b.expiresAt) - Date.parse(a.expiresAt))[0]
    || null

  // A pending invite only blocks a new one while its backing invite still works.
  const invitedIdentities = useMemo(() => {
    const activeTokens = new Set(invites.filter((invite) => isActive(invite, now)).map((invite) => invite.token))
    return new Set(dmInvites
      .filter((inv) => inv.serverId === serverId && inv.status === 'Pending' && activeTokens.has(inv.inviteToken))
      .map((inv) => key(inv.recipientIdentity)))
  }, [dmInvites, invites, now, serverId])

  const people = useMemo(() => {
    const memberSet = new Set(members.map((member) => key(member.userIdentity)))
    const friendSet = new Set(friends
      .filter((friend) => friend.status === 'Accepted')
      .flatMap((friend) => [key(friend.userA), key(friend.userB)]))
    return Object.values(usersByIdentity)
      .filter((user) => key(user.identity) !== key(selfIdentity ?? '') && !memberSet.has(key(user.identity)))
      .map((user) => ({
        identity: user.identity,
        username: user.username,
        label: user.displayName || user.username,
        avatarUrl: user.avatarUrl,
        friend: friendSet.has(key(user.identity)),
      }))
      .sort((a, b) => Number(b.friend) - Number(a.friend) || a.label.localeCompare(b.label, undefined, { sensitivity: 'base' }))
  }, [friends, members, selfIdentity, usersByIdentity])

  const needle = query.trim().toLowerCase()
  const shownPeople = needle
    ? people.filter((person) => person.label.toLowerCase().includes(needle) || person.username.toLowerCase().includes(needle))
    : people

  const invitePerson = async (identity: string) => {
    setSending((prev) => new Set(prev).add(key(identity)))
    try {
      await reducers.sendDmServerInvite(identity, serverId)
    } catch (error) {
      toast.error('Could not send the invite', { description: error instanceof Error ? error.message : undefined })
    } finally {
      setSending((prev) => {
        const next = new Set(prev)
        next.delete(key(identity))
        return next
      })
    }
  }

  const createLink = async () => {
    setCreating(true)
    setTokensBeforeCreate(new Set(invites.map((invite) => invite.token)))
    try {
      await reducers.createInvite(serverId, expirySeconds, maxUses === '' ? undefined : maxUses, [])
      setEditingLink(false)
    } catch (error) {
      toast.error('Could not create the link', { description: error instanceof Error ? error.message : undefined })
    } finally {
      setCreating(false)
    }
  }

  const deleteLink = (token: string) => {
    reducers.deleteInvite(token).catch((error: unknown) => {
      toast.error('Could not delete the link', { description: error instanceof Error ? error.message : undefined })
    })
  }

  const linkUrl = (token: string) => `${inviteBaseUrl}/${token}`
  const showSettings = editingLink || !shownLink

  return (
    <div className="flex min-h-0 flex-col gap-5">
      <DialogHeader>
        <DialogTitle className="truncate pr-6">Invite people to {server?.name ?? 'this space'}</DialogTitle>
      </DialogHeader>

      {!canInvite ? (
        <p className="text-sm text-muted-foreground">Only the owner and moderators can invite people to this space.</p>
      ) : <>
        <section className="flex min-h-0 flex-col gap-2">
          <div className="relative">
            <SearchIcon className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              aria-label="Search people to invite"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search friends"
              className="pl-8"
              spellCheck={false}
              autoCorrect="off"
              autoCapitalize="none"
              autoComplete="off"
            />
          </div>
          {shownPeople.length === 0 ? (
            <p className="px-1 py-3 text-sm text-muted-foreground">
              {people.length === 0
                ? 'Everyone you know is already here. Send a link to invite someone new.'
                : `No one matches “${query.trim()}”. Only friends and people who share a space with you are listed. Send anyone else a link.`}
            </p>
          ) : (
            <ScrollArea className="max-h-64">
              <ul className="space-y-0.5 pr-2">
                {shownPeople.map((person) => (
                  <PersonRow
                    key={person.identity}
                    label={person.label}
                    username={person.username}
                    avatarUrl={person.avatarUrl}
                    state={invitedIdentities.has(key(person.identity)) ? 'invited' : sending.has(key(person.identity)) ? 'sending' : 'idle'}
                    onInvite={() => void invitePerson(person.identity)}
                  />
                ))}
              </ul>
            </ScrollArea>
          )}
        </section>

        <section className="space-y-2 border-t border-border/70 pt-4">
          <h3 className="text-sm font-medium">Or send an invite link</h3>
          {!inviteBaseUrl ? (
            <p className="text-sm text-muted-foreground">Links can’t be opened on this server because it has no web client. Invite people directly above.</p>
          ) : <>
            {shownLink ? <>
              <div className="flex gap-2">
                <Input readOnly aria-label="Invite link" value={linkUrl(shownLink.token)} onFocus={(event) => event.currentTarget.select()} className="font-mono text-xs" />
                <Button
                  type="button"
                  variant="outline"
                  size="icon"
                  aria-label={qrToken === shownLink.token ? 'Hide QR code' : 'Show QR code'}
                  aria-pressed={qrToken === shownLink.token}
                  onClick={() => setQrToken((token) => (token === shownLink.token ? null : shownLink.token))}
                >
                  <QrCodeIcon className="size-4" />
                </Button>
                <CopyButton text={linkUrl(shownLink.token)} />
              </div>
              {qrToken === shownLink.token ? (
                <div className="flex justify-center py-1"><div className="rounded-lg bg-white p-3"><QRCodeSVG value={linkUrl(shownLink.token)} size={160} /></div></div>
              ) : null}
              <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                <span>{describeExpiry(shownLink.expiresAt, now)} · {shownLink.maxUses == null ? 'No use limit' : describeUses(shownLink)}</span>
                {!editingLink ? (
                  <Button type="button" variant="link" size="sm" className="h-auto px-0 text-xs" onClick={() => setEditingLink(true)}>Change</Button>
                ) : null}
              </div>
            </> : null}

            {showSettings ? (
              <div className="space-y-3 rounded-lg border border-border/70 p-3">
                <LinkSettings expirySeconds={expirySeconds} maxUses={maxUses} onExpiryChange={setExpirySeconds} onMaxUsesChange={setMaxUses} />
                <div className="flex justify-end gap-2">
                  {shownLink ? <Button type="button" variant="ghost" size="sm" onClick={() => setEditingLink(false)}>Cancel</Button> : null}
                  <Button type="button" size="sm" disabled={creating} onClick={() => void createLink()}>
                    {creating ? 'Creating…' : shownLink ? 'Create new link' : 'Create invite link'}
                  </Button>
                </div>
              </div>
            ) : null}

            {links.length > 0 ? (
              <details className="group pt-1">
                <summary className="flex cursor-pointer list-none items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
                  <ChevronRightIcon className="size-3.5 transition-transform group-open:rotate-90" />
                  All links ({links.length})
                </summary>
                <ul className="mt-2 space-y-1">
                  {links.map((invite) => {
                    const active = isActive(invite, now)
                    return (
                      <li key={invite.token} className={`flex items-center gap-2 rounded-md bg-muted/30 px-2 py-1.5 ${active ? '' : 'opacity-60'}`}>
                        <div className="min-w-0 flex-1">
                          <p className="truncate font-mono text-xs">{invite.token}</p>
                          <p className="truncate text-[11px] text-muted-foreground">
                            {active ? describeExpiry(invite.expiresAt, now) : 'No longer works'} · {describeUses(invite)}
                          </p>
                        </div>
                        {active ? <CopyButton text={linkUrl(invite.token)} /> : null}
                        <Button type="button" variant="ghost" size="icon-sm" aria-label="Delete link" onClick={() => deleteLink(invite.token)}>
                          <Trash2Icon className="size-3.5" />
                        </Button>
                      </li>
                    )
                  })}
                </ul>
              </details>
            ) : null}
          </>}
        </section>
      </>}

      <div className="flex justify-end">
        <Button type="button" variant="outline" onClick={onClose}>Done</Button>
      </div>
    </div>
  )
}
