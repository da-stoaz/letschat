import { useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { CheckIcon, SearchIcon } from 'lucide-react'
import { toast } from 'sonner'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Button } from '@/components/ui/button'
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar'
import { reducers } from '../../lib/spacetimedb'
import { userInitials } from '../../layouts/app-layout/helpers'
import { useConnectionStore } from '../../stores/connectionStore'
import { useGroupStore } from '../../stores/groupStore'
import { useAcceptedFriends } from './people'
import type { Identity } from '../../types/domain'

/** The group this client just created, once the (coalesced) sync delivers it. */
function waitForCreatedGroup(before: Set<number>, owner: Identity | null): Promise<number | null> {
  const find = () => useGroupStore.getState().groups
    .find((g) => !before.has(g.id) && owner !== null && g.ownerIdentity.toLowerCase() === owner.toLowerCase())?.id ?? null
  return new Promise((resolve) => {
    const found = find()
    if (found !== null) return resolve(found)
    const unsubscribe = useGroupStore.subscribe(() => {
      const id = find()
      if (id === null) return
      clearTimeout(timeout)
      unsubscribe()
      resolve(id)
    })
    const timeout = setTimeout(() => { unsubscribe(); resolve(null) }, 5000)
  })
}

/** Mirrors the module's `MAX_GROUP_MEMBERS`; the reducer enforces it. */
export const MAX_GROUP_MEMBERS = 10

type Mode =
  | { kind: 'create'; preselected?: Identity[] }
  | { kind: 'add'; groupId: number; memberIdentities: Identity[] }

/**
 * Pick friends for a new group, or to add to an existing one. A new group
 * needs at least two others (3 people); the cap is 10 including you.
 */
export function GroupPickerDialog({ open, onOpenChange, mode }: {
  open: boolean
  onOpenChange: (open: boolean) => void
  mode: Mode
}) {
  const navigate = useNavigate()
  const friends = useAcceptedFriends()
  const [query, setQuery] = useState('')
  const [name, setName] = useState('')
  const [picked, setPicked] = useState<Identity[]>(mode.kind === 'create' ? mode.preselected ?? [] : [])
  const [pending, setPending] = useState(false)

  const existing = useMemo(
    () => new Set(mode.kind === 'add' ? mode.memberIdentities.map((id) => id.toLowerCase()) : []),
    [mode],
  )
  const candidates = friends.filter((friend) => !existing.has(friend.identity.toLowerCase()))
  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase()
    return needle ? candidates.filter((f) => `${f.label} ${f.username}`.toLowerCase().includes(needle)) : candidates
  }, [candidates, query])

  const slots = MAX_GROUP_MEMBERS - (mode.kind === 'add' ? mode.memberIdentities.length : 1)
  const tooFew = mode.kind === 'create' ? picked.length < 2 : picked.length < 1
  const full = picked.length >= slots

  const reset = () => {
    setQuery('')
    setName('')
    setPicked([])
  }

  const submit = async () => {
    setPending(true)
    try {
      if (mode.kind === 'create') {
        const before = new Set(useGroupStore.getState().groups.map((g) => g.id))
        await reducers.createGroup(picked, name)
        const created = await waitForCreatedGroup(before, useConnectionStore.getState().identity)
        if (created !== null) navigate(`/app/group/${created}`)
      } else {
        // oxlint-disable-next-line react-doctor/async-await-in-loop -- each add re-checks the size cap server-side
        for (const identity of picked) await reducers.addGroupMember(mode.groupId, identity)
      }
      reset()
      onOpenChange(false)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Could not update the group.')
    } finally {
      setPending(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) reset(); onOpenChange(next) }}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{mode.kind === 'create' ? 'New group' : 'Add people'}</DialogTitle>
        </DialogHeader>

        {mode.kind === 'create' ? (
          <Input
            value={name}
            onChange={(event) => setName(event.target.value)}
            aria-label="Group name (optional)"
            placeholder="Group name (optional)"
            maxLength={100}
          />
        ) : null}

        <div className="relative">
          <SearchIcon className="pointer-events-none absolute left-2.5 top-2.5 size-4 text-muted-foreground" />
          <Input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            aria-label="Search friends"
            placeholder="Search friends"
            className="pl-8"
            spellCheck={false}
            autoComplete="off"
          />
        </div>

        <ScrollArea className="h-72 max-h-[calc(var(--app-height,100dvh)-16rem)] rounded-md border border-border/70 bg-muted/20 p-2">
          <div className="space-y-1">
            {filtered.length > 0 ? filtered.map((friend) => {
              const selected = picked.includes(friend.identity)
              return (
                <Button
                  key={friend.identity}
                  variant={selected ? 'secondary' : 'ghost'}
                  aria-pressed={selected}
                  disabled={!selected && full}
                  className="h-auto w-full justify-start gap-2 rounded-lg py-2"
                  onClick={() => setPicked((current) => selected
                    ? current.filter((id) => id !== friend.identity)
                    : [...current, friend.identity])}
                >
                  <Avatar className="size-8 rounded-full">
                    {friend.avatarUrl ? <AvatarImage src={friend.avatarUrl} alt={friend.label} /> : null}
                    <AvatarFallback className="rounded-full bg-primary/10 text-[10px]">{userInitials(friend.label)}</AvatarFallback>
                  </Avatar>
                  <div className="min-w-0 flex-1 text-left">
                    <p className="truncate text-sm">{friend.label}</p>
                    <p className="truncate text-xs text-muted-foreground">@{friend.username}</p>
                  </div>
                  {selected ? <CheckIcon className="size-4 text-primary" /> : null}
                </Button>
              )
            }) : (
              <p className="px-2 py-4 text-xs text-muted-foreground">
                {candidates.length === 0 ? 'Only friends can be added to a group.' : 'No matching friends found.'}
              </p>
            )}
          </div>
        </ScrollArea>

        <div className="flex items-center justify-between gap-2">
          <p className="text-xs text-muted-foreground">
            {full ? `Groups are limited to ${MAX_GROUP_MEMBERS} people.` : mode.kind === 'create' && tooFew ? 'Pick at least two friends.' : null}
          </p>
          <Button disabled={tooFew || pending} onClick={() => void submit()}>
            {pending ? 'Working…' : mode.kind === 'create' ? 'Create group' : 'Add'}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
