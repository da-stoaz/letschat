import { useCallback, useState, type ReactNode } from 'react'
import { useNavigate } from 'react-router-dom'
import { CrownIcon, LogOutIcon, MoreHorizontalIcon, PencilIcon, UserMinusIcon, UserPlusIcon } from 'lucide-react'
import { toast } from 'sonner'
import { Sheet, SheetContent, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel } from '@/components/ui/dropdown-menu'
import { ConfirmActionDialog } from '../../components/ConfirmActionDialog'
import { reducers } from '../../lib/spacetimedb'
import { sameIdentity } from '../../lib/spacetimedb/mappers'
import { userInitials } from '../../layouts/app-layout/helpers'
import { GroupPickerDialog, MAX_GROUP_MEMBERS } from './GroupPickerDialog'
import type { Person } from './people'
import { UserContextMenu, UserMenuButton } from '../users/UserMenu'
import { UserMenuExtrasContext } from '../users/userMenuContext'
import type { GroupConversation, Identity } from '../../types/domain'

type MemberConfirm = { kind: 'remove' | 'transfer'; person: Person }

/**
 * The owner's actions on group members, added to every user menu inside the
 * group (members sheet, chat authors, call tiles), with their confirm dialog.
 */
export function GroupMemberActions({ group, members, selfIdentity, children }: {
  group: GroupConversation
  members: Person[]
  selfIdentity: Identity | null
  children: ReactNode
}) {
  const [confirm, setConfirm] = useState<MemberConfirm | null>(null)
  const isOwner = selfIdentity !== null && sameIdentity(group.ownerIdentity, selfIdentity)
  const extras = useCallback((identity: string) => {
    const person = members.find((m) => sameIdentity(m.identity, identity))
    if (!isOwner || !person || sameIdentity(identity, group.ownerIdentity)) return null
    return (
      <DropdownMenuGroup>
        <DropdownMenuLabel>Group</DropdownMenuLabel>
        <DropdownMenuItem onClick={() => setConfirm({ kind: 'transfer', person })}><CrownIcon />Make owner</DropdownMenuItem>
        <DropdownMenuItem variant="destructive" onClick={() => setConfirm({ kind: 'remove', person })}>
          <UserMinusIcon />Remove from group
        </DropdownMenuItem>
      </DropdownMenuGroup>
    )
  }, [group.ownerIdentity, isOwner, members])

  return (
    <UserMenuExtrasContext value={extras}>
      {children}
      <ConfirmActionDialog
        open={confirm !== null}
        onClose={() => setConfirm(null)}
        title={confirm?.kind === 'remove' ? `Remove ${confirm.person.label}?` : `Make ${confirm?.person.label ?? ''} the owner?`}
        description={confirm?.kind === 'remove'
          ? 'They lose access to the conversation and its history.'
          : 'You will no longer be able to rename the group or remove people.'}
        action={confirm?.kind === 'remove' ? 'Remove' : 'Make owner'}
        onConfirm={async () => {
          if (!confirm) return
          if (confirm.kind === 'remove') await reducers.removeGroupMember(group.id, confirm.person.identity)
          else await reducers.transferGroupOwnership(group.id, confirm.person.identity)
        }}
      />
    </UserMenuExtrasContext>
  )
}

export function GroupMembersSheet({ open, onOpenChange, group, members, selfIdentity }: {
  open: boolean
  onOpenChange: (open: boolean) => void
  group: GroupConversation
  members: Person[]
  selfIdentity: Identity | null
}) {
  const navigate = useNavigate()
  const isOwner = selfIdentity !== null && sameIdentity(group.ownerIdentity, selfIdentity)
  const [adding, setAdding] = useState(false)
  const [renaming, setRenaming] = useState<string | null>(null)
  const [confirmLeave, setConfirmLeave] = useState(false)

  const saveName = async () => {
    try {
      await reducers.renameGroup(group.id, renaming)
      setRenaming(null)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Could not rename the group.')
    }
  }

  return (
    <>
      <Sheet open={open} onOpenChange={onOpenChange}>
        <SheetContent className="data-[side=right]:w-full sm:max-w-sm">
          <SheetHeader><SheetTitle>Members · {members.length}</SheetTitle></SheetHeader>
          <div className="flex min-h-0 flex-1 flex-col gap-3 px-3 pb-3">
            {isOwner ? (
              renaming === null ? (
                <Button variant="outline" size="sm" className="justify-start" onClick={() => setRenaming(group.name ?? '')}>
                  <PencilIcon className="size-4" /> Rename group
                </Button>
              ) : (
                <form className="flex gap-2" onSubmit={(event) => { event.preventDefault(); void saveName() }}>
                  <Input
                    autoFocus
                    value={renaming}
                    onChange={(event) => setRenaming(event.target.value)}
                    aria-label="Group name"
                    placeholder="Leave empty to show member names"
                    maxLength={100}
                  />
                  <Button type="submit" size="sm">Save</Button>
                </form>
              )
            ) : null}

            <Button
              variant="outline"
              size="sm"
              className="justify-start"
              disabled={members.length >= MAX_GROUP_MEMBERS}
              title={members.length >= MAX_GROUP_MEMBERS ? `Groups are limited to ${MAX_GROUP_MEMBERS} people.` : undefined}
              onClick={() => setAdding(true)}
            >
              <UserPlusIcon className="size-4" /> Add people
            </Button>

            <ul className="min-h-0 flex-1 space-y-1 overflow-y-auto">
              {members.map((person) => {
                const self = selfIdentity !== null && sameIdentity(person.identity, selfIdentity)
                const owner = sameIdentity(person.identity, group.ownerIdentity)
                return (
                  <UserContextMenu key={person.identity} identity={person.identity}>
                  <li className="group flex items-center gap-2 rounded-lg px-2 py-1.5 hover:bg-muted/50">
                    <Avatar className="size-8 rounded-full">
                      {person.avatarUrl ? <AvatarImage src={person.avatarUrl} alt={person.label} /> : null}
                      <AvatarFallback className="rounded-full bg-primary/10 text-[10px]">{userInitials(person.label)}</AvatarFallback>
                    </Avatar>
                    <div className="min-w-0 flex-1">
                      <p className="flex items-center gap-1 truncate text-sm">
                        {person.label}
                        {owner ? <CrownIcon aria-label="Owner" className="size-3.5 text-yellow-500" /> : null}
                      </p>
                      <p className="truncate text-[11px] text-muted-foreground">@{person.username}</p>
                    </div>
                    {self ? <Badge variant="outline" className="text-[10px]">You</Badge> : (
                      <UserMenuButton
                        identity={person.identity}
                        align="end"
                        label={`Actions for ${person.label}`}
                        className="touch-visible flex size-6 items-center justify-center rounded opacity-0 transition-opacity hover:bg-muted group-hover:opacity-100 group-focus-within:opacity-100 data-popup-open:opacity-100"
                      >
                        <MoreHorizontalIcon className="size-3.5 text-muted-foreground" />
                      </UserMenuButton>
                    )}
                  </li>
                  </UserContextMenu>
                )
              })}
            </ul>

            <Button variant="ghost" size="sm" className="justify-start text-destructive" onClick={() => setConfirmLeave(true)}>
              <LogOutIcon className="size-4" /> Leave group
            </Button>
          </div>
        </SheetContent>
      </Sheet>

      <GroupPickerDialog
        open={adding}
        onOpenChange={setAdding}
        mode={{ kind: 'add', groupId: group.id, memberIdentities: members.map((m) => m.identity) }}
      />

      <ConfirmActionDialog
        open={confirmLeave}
        onClose={() => setConfirmLeave(false)}
        title="Leave group?"
        description={members.length <= 1
          ? 'You are the last member: the group and its messages will be deleted.'
          : 'You will lose access to the conversation and its history.'}
        action="Leave"
        onConfirm={async () => {
          await reducers.leaveGroup(group.id)
          onOpenChange(false)
          navigate('/app/dm/friends')
        }}
      />
    </>
  )
}
