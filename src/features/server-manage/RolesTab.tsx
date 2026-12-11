import { useState } from 'react'
import { ArrowDownIcon, ArrowUpIcon, PencilIcon, PlusIcon, Trash2Icon } from 'lucide-react'
import { toast } from 'sonner'
import { reducers } from '../../lib/spacetimedb'
import { hasPermission, PERMISSIONS, type Standing } from '../../lib/permissions'
import { useSpaceRolesStore } from '../../stores/spaceRolesStore'
import type { SpaceRole } from '../../types/domain'
import { ConfirmActionDialog } from '@/components/ConfirmActionDialog'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Switch } from '@/components/ui/switch'

const NO_ROLES: SpaceRole[] = []
const DEFAULT_COLOR = '#5865f2'

function errorText(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback
}

/** Create (role null) or edit a role: name, color and permissions. */
function RoleEditor({ serverId, role, actor, onClose }: {
  serverId: number
  role: SpaceRole | null
  actor: Standing
  onClose: () => void
}) {
  const [name, setName] = useState(role?.name ?? '')
  const [color, setColor] = useState<string | null>(role ? role.color : null)
  const [permissions, setPermissions] = useState(role?.permissions ?? 0)
  const [saving, setSaving] = useState(false)

  const save = async () => {
    setSaving(true)
    try {
      if (role) await reducers.updateSpaceRole(role.id, name.trim(), color, permissions)
      else await reducers.createSpaceRole(serverId, name.trim(), color, permissions)
      onClose()
    } catch (error) {
      toast.error(role ? 'Could not save the role' : 'Could not create the role', { description: errorText(error, '') })
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{role ? `Edit ${role.name}` : 'New role'}</DialogTitle>
        </DialogHeader>
        <form
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault()
            void save()
          }}
        >
          <div className="space-y-1.5">
            <Label htmlFor="role-name">Name</Label>
            <Input id="role-name" value={name} maxLength={32} required autoFocus onChange={(e) => setName(e.target.value)} />
          </div>
          <div className="flex items-center justify-between gap-3">
            <Label htmlFor="role-color-on">Color</Label>
            <div className="flex items-center gap-2">
              {color !== null ? (
                <input
                  type="color"
                  aria-label="Role color"
                  value={color}
                  onChange={(e) => setColor(e.target.value)}
                  className="h-7 w-10 cursor-pointer rounded border border-border bg-transparent"
                />
              ) : null}
              <Switch id="role-color-on" checked={color !== null} onCheckedChange={(on) => setColor(on ? DEFAULT_COLOR : null)} />
            </div>
          </div>
          <div className="space-y-1">
            <p className="text-sm font-medium">Permissions</p>
            <div className="max-h-72 overflow-y-auto pr-2">
              {PERMISSIONS.map(({ bit, label, description }) => {
                const on = (permissions & bit) === bit
                // You can only hand out what you have yourself; existing bits may stay or go.
                const locked = !on && !hasPermission(actor, bit)
                return (
                  <label key={bit} className="flex items-start justify-between gap-3 rounded-md px-1 py-2 hover:bg-muted/40">
                    <span className="min-w-0">
                      <span className="block text-sm">{label}</span>
                      {locked ? (
                        <span className="block text-xs text-muted-foreground">You don't have this permission yourself.</span>
                      ) : description ? (
                        <span className="block text-xs text-muted-foreground">{description}</span>
                      ) : null}
                    </span>
                    <Switch
                      checked={on}
                      disabled={locked}
                      onCheckedChange={(next) => setPermissions((value) => (next ? value | bit : value & ~bit))}
                    />
                  </label>
                )
              })}
            </div>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
            <Button type="submit" disabled={saving || name.trim().length === 0}>{role ? 'Save' : 'Create role'}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

export function RolesTab({ serverId, standing }: { serverId: number; standing: Standing }) {
  const roles = useSpaceRolesStore((s) => s.rolesByServer[serverId] ?? NO_ROLES)
  const heldByMember = useSpaceRolesStore((s) => s.memberRoleIds[serverId])
  const [editing, setEditing] = useState<SpaceRole | 'new' | null>(null)
  const [deleting, setDeleting] = useState<SpaceRole | null>(null)

  const memberCount = (roleId: number) =>
    Object.values(heldByMember ?? {}).filter((ids) => ids.includes(roleId)).length
  // Roles at or above your own highest role are out of reach (the owner reaches all).
  const manageable = (role: SpaceRole) => standing.isOwner || role.position < standing.top

  const move = (role: SpaceRole, direction: 1 | -1) => {
    reducers.moveSpaceRole(role.id, direction).catch((error: unknown) =>
      toast.error('Could not move the role', { description: errorText(error, '') }))
  }

  return (
    <Card className="flex h-full min-h-0 flex-col border-border/70 bg-background/40">
      <CardHeader className="flex flex-row items-center justify-between gap-3 space-y-0">
        <CardTitle className="text-base">Roles</CardTitle>
        <Button type="button" size="sm" onClick={() => setEditing('new')}>
          <PlusIcon className="size-4" />
          New role
        </Button>
      </CardHeader>
      <CardContent className="flex min-h-0 flex-1 flex-col gap-2 pt-0">
        <p className="text-xs text-muted-foreground">
          Higher roles outrank lower ones: members can only act on people and roles below their own highest role.
        </p>
        <ScrollArea className="h-full pr-2">
          <ul className="space-y-1">
            {roles.map((role, index) => {
              const canManage = manageable(role)
              const count = memberCount(role.id)
              return (
                <li key={role.id} className="flex items-center gap-3 rounded-lg border border-border/60 bg-background/50 px-3 py-2">
                  <span className="size-3 shrink-0 rounded-full bg-muted-foreground" style={role.color ? { background: role.color } : undefined} />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium" style={role.color ? { color: role.color } : undefined}>{role.name}</p>
                    <p className="text-xs text-muted-foreground">{count === 1 ? '1 member' : `${count} members`}</p>
                  </div>
                  {role.legacyModerator ? <Badge variant="outline">Built-in</Badge> : null}
                  <div className="flex items-center gap-0.5">
                    <Button type="button" variant="ghost" size="icon-sm" aria-label={`Move ${role.name} up`}
                      disabled={!canManage || index === 0 || !manageable(roles[index - 1])} onClick={() => move(role, 1)}>
                      <ArrowUpIcon />
                    </Button>
                    <Button type="button" variant="ghost" size="icon-sm" aria-label={`Move ${role.name} down`}
                      disabled={!canManage || index === roles.length - 1} onClick={() => move(role, -1)}>
                      <ArrowDownIcon />
                    </Button>
                    <Button type="button" variant="ghost" size="icon-sm" aria-label={`Edit ${role.name}`}
                      disabled={!canManage} onClick={() => setEditing(role)}>
                      <PencilIcon />
                    </Button>
                    {role.legacyModerator ? null : (
                      <Button type="button" variant="ghost" size="icon-sm" aria-label={`Delete ${role.name}`}
                        disabled={!canManage} onClick={() => setDeleting(role)}>
                        <Trash2Icon />
                      </Button>
                    )}
                  </div>
                </li>
              )
            })}
          </ul>
          {roles.length === 0 ? (
            <p className="py-10 text-center text-sm text-muted-foreground">No roles yet.</p>
          ) : null}
        </ScrollArea>
      </CardContent>

      {editing !== null ? (
        <RoleEditor serverId={serverId} role={editing === 'new' ? null : editing} actor={standing} onClose={() => setEditing(null)} />
      ) : null}
      {deleting ? (
        <ConfirmActionDialog
          open
          title={`Delete ${deleting.name}?`}
          description="Everyone holding it loses it, and with it the restricted channels it opens."
          action="Delete role"
          onClose={() => setDeleting(null)}
          onConfirm={() => reducers.deleteSpaceRole(deleting.id)}
        />
      ) : null}
    </Card>
  )
}
