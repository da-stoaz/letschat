import { useMemo, useState, type ReactNode } from 'react'
import { flexRender, type SortingState } from '@tanstack/react-table'
import {
  type LegacyColumn as Column,
  type LegacyColumnDef as ColumnDef,
  getCoreRowModel,
  getFilteredRowModel,
  getSortedRowModel,
  useLegacyTable as useReactTable,
} from '@tanstack/react-table/legacy'
import {
  ArrowDownIcon,
  ArrowUpIcon,
  ChevronsUpDownIcon,
  ListXIcon,
  MoreHorizontalIcon,
} from 'lucide-react'
import { cn } from '../../lib/utils'
import type { ServerMemberWithUser } from '../../stores/membersStore'
import type { SpaceRole } from '../../types/domain'
import { useSpaceRolesStore } from '../../stores/spaceRolesStore'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { formatMemberSince, hasActiveTimeout, matchesSearch, memberLabel, memberUsername, roleBadgeClassName } from './helpers'
import { ListSearchInput } from './ListSearchInput'
import type { MemberActionModal } from './types'
import { UserContextMenu, UserMenuButton } from '../users/UserMenu'

type MembersTabProps = {
  serverId: number
  sortedMembers: ServerMemberWithUser[]
  selfIdentity: string | null
  canSeeBans: boolean
  onSetMemberAction: (action: MemberActionModal) => void
}

const NO_ROLES: SpaceRole[] = []

/** A column header that toggles this column's sort, with a direction indicator. */
function SortHeader({
  column,
  children,
  align = 'left',
}: {
  column: Column<ServerMemberWithUser, unknown>
  children: ReactNode
  align?: 'left' | 'right'
}) {
  const sorted = column.getIsSorted()
  return (
    <button
      type="button"
      onClick={() => column.toggleSorting(sorted === 'asc')}
      className={cn(
        '-mx-1 inline-flex items-center gap-1 rounded px-1 py-0.5 font-medium hover:text-foreground',
        sorted ? 'text-foreground' : 'text-muted-foreground',
        align === 'right' && 'flex-row-reverse',
      )}
    >
      {children}
      {sorted === 'asc' ? (
        <ArrowUpIcon className="size-3.5" />
      ) : sorted === 'desc' ? (
        <ArrowDownIcon className="size-3.5" />
      ) : (
        <ChevronsUpDownIcon className="size-3.5 opacity-40" />
      )}
    </button>
  )
}

export function MembersTab({
  serverId,
  sortedMembers,
  selfIdentity,
  canSeeBans,
  onSetMemberAction,
}: MembersTabProps) {
  const [sorting, setSorting] = useState<SortingState>([{ id: 'role', desc: false }])
  const [search, setSearch] = useState('')
  const roles = useSpaceRolesStore((s) => s.rolesByServer[serverId] ?? NO_ROLES)
  const heldByMember = useSpaceRolesStore((s) => s.memberRoleIds[serverId])

  const normalizedSelf = selfIdentity?.toLowerCase() ?? null

  const columns = useMemo<ColumnDef<ServerMemberWithUser>[]>(
    () => {
      const rolesOf = (m: ServerMemberWithUser) =>
        roles.filter((role) => heldByMember?.[m.userIdentity.toLowerCase()]?.includes(role.id))
      // A pre-roles server, or a space not migrated yet: the fixed Moderator role.
      const legacyModerator = (m: ServerMemberWithUser) => m.role === 'Moderator' && !roles.some((r) => r.legacyModerator)
      return [
      {
        id: 'user',
        accessorFn: (m) => memberLabel(m),
        header: ({ column }) => <SortHeader column={column}>User</SortHeader>,
        cell: ({ row }) => {
          const member = row.original
          const isSelf = normalizedSelf !== null && normalizedSelf === member.userIdentity.toLowerCase()
          return (
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <p className="truncate font-medium">{memberLabel(member)}</p>
                {hasActiveTimeout(member) ? <Badge variant="outline">Timed out</Badge> : null}
                {isSelf ? <Badge variant="secondary">You</Badge> : null}
              </div>
              <p className="truncate text-xs text-muted-foreground">@{memberUsername(member)}</p>
            </div>
          )
        },
      },
      {
        id: 'role',
        // Highest role first; roles are sorted top-down already.
        accessorFn: (m) => (m.role === 'Owner' ? -Infinity : -Math.max(rolesOf(m)[0]?.position ?? 0, legacyModerator(m) ? 1 : 0)),
        header: ({ column }) => <SortHeader column={column}>Roles</SortHeader>,
        cell: ({ row }) => {
          const member = row.original
          const held = rolesOf(member)
          if (member.role === 'Owner' || legacyModerator(member) || held.length === 0) {
            const label = member.role === 'Owner' ? 'Owner' : legacyModerator(member) ? 'Moderator' : 'Member'
            return <Badge variant="outline" className={roleBadgeClassName(label)}>{label}</Badge>
          }
          return (
            <div className="flex flex-wrap gap-1">
              {held.map((role) => (
                <Badge key={role.id} variant="outline" className="gap-1.5">
                  <span className="size-2 rounded-full bg-muted-foreground" style={role.color ? { background: role.color } : undefined} />
                  {role.name}
                </Badge>
              ))}
            </div>
          )
        },
      },
      {
        id: 'joinedAt',
        accessorFn: (m) => m.joinedAt,
        header: ({ column }) => <SortHeader column={column}>Member since</SortHeader>,
        cell: ({ row }) => (
          <span className="text-xs text-muted-foreground">{formatMemberSince(row.original.joinedAt)}</span>
        ),
      },
      {
        id: 'actions',
        enableSorting: false,
        header: () => <span className="text-muted-foreground">Actions</span>,
        cell: ({ row }) => {
          const member = row.original
          if (normalizedSelf !== null && normalizedSelf === member.userIdentity.toLowerCase()) {
            return <span className="text-xs text-muted-foreground">—</span>
          }
          return (
            <UserMenuButton
              identity={member.userIdentity}
              align="end"
              label={`Actions for ${memberLabel(member)}`}
              className="inline-flex size-8 items-center justify-center rounded-md border border-border/70 bg-background/70 hover:bg-muted"
            >
              <MoreHorizontalIcon className="size-4" />
            </UserMenuButton>
          )
        },
      },
    ]
    },
    [normalizedSelf, roles, heldByMember],
  )

  const table = useReactTable({
    data: sortedMembers,
    columns,
    state: { sorting, globalFilter: search },
    onSortingChange: setSorting,
    onGlobalFilterChange: setSearch,
    globalFilterFn: (row, _columnId, value) =>
      matchesSearch(value, memberLabel(row.original), memberUsername(row.original)),
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
    getFilteredRowModel: getFilteredRowModel(),
  })

  const rows = table.getRowModel().rows

  return (
    <Card className="flex h-full min-h-0 flex-col border-border/70 bg-background/40">
      <CardHeader className="flex flex-row items-center justify-between gap-3 space-y-0">
        <div>
          <CardTitle className="text-base">Members</CardTitle>
          <CardDescription>Roles, join dates, and moderation controls.</CardDescription>
        </div>
        <div className="flex items-center gap-2">
          <Badge variant="secondary">{sortedMembers.length}</Badge>
          {canSeeBans ? (
            <Button type="button" variant="outline" size="sm" onClick={() => onSetMemberAction({ kind: 'banList' })}>
              <ListXIcon className="size-4" />
              Ban List
            </Button>
          ) : null}
        </div>
      </CardHeader>
      <CardContent className="flex min-h-0 flex-1 flex-col gap-3 pt-0">
        <ListSearchInput value={search} onChange={setSearch} placeholder="Search by name or @username…" />

        <ScrollArea className="h-full pr-2">
          <Table>
            <TableHeader>
              {table.getHeaderGroups().map((headerGroup) => (
                <TableRow key={headerGroup.id}>
                  {headerGroup.headers.map((header) => (
                    <TableHead
                      key={header.id}
                      className={header.column.id === 'actions' ? 'w-[80px] text-right' : undefined}
                    >
                      {header.isPlaceholder
                        ? null
                        : flexRender(header.column.columnDef.header, header.getContext())}
                    </TableHead>
                  ))}
                </TableRow>
              ))}
            </TableHeader>
            <TableBody>
              {rows.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={columns.length} className="py-10 text-center text-sm text-muted-foreground">
                    {search.trim().length > 0 ? 'No members match your search.' : 'No members yet.'}
                  </TableCell>
                </TableRow>
              ) : (
                rows.map((row) => (
                  <UserContextMenu key={row.id} identity={row.original.userIdentity}>
                  <TableRow>
                    {row.getVisibleCells().map((cell) => (
                      <TableCell
                        key={cell.id}
                        className={cn(
                          cell.column.id === 'user' && 'max-w-[260px]',
                          cell.column.id === 'actions' && 'text-right',
                        )}
                      >
                        {flexRender(cell.column.columnDef.cell, cell.getContext())}
                      </TableCell>
                    ))}
                  </TableRow>
                  </UserContextMenu>
                ))
              )}
            </TableBody>
          </Table>
        </ScrollArea>
      </CardContent>
    </Card>
  )
}
