import { useMemo, useState } from 'react'
import { Navigate, useLocation, useNavigate, useParams } from 'react-router-dom'
import { reducers } from '../lib/spacetimedb'
import { useChannelsStore } from '../stores/channelsStore'
import { useConnectionStore } from '../stores/connectionStore'
import { useMembersStore, type ServerMemberWithUser } from '../stores/membersStore'
import { useJoinRequestStore, type JoinRequestWithUser } from '../stores/joinRequestStore'
import { useServersStore } from '../stores/serversStore'
import { useSpaceStanding } from '../hooks/useSpaceStanding'
import {
  BAN_MEMBERS, canOpenSpaceSettings, hasPermission, MANAGE_CHANNELS, MANAGE_JOIN_REQUESTS, MANAGE_ROLES, MANAGE_SPACE, VIEW_AUDIT_LOG,
} from '../lib/permissions'
import { useSpaceRolesStore } from '../stores/spaceRolesStore'
import { RolesTab } from '../features/server-manage/RolesTab'
import type { Channel, ServerInvitePolicy } from '../types/domain'
import { ChannelsTab } from '../features/server-manage/ChannelsTab'
import { MembersTab } from '../features/server-manage/MembersTab'
import { RequestsTab } from '../features/server-manage/RequestsTab'
import { AuditLogTab } from '../features/server-manage/AuditLogTab'
import { useAuditLogStore } from '../stores/auditLogStore'
import { ServerTab } from '../features/server-manage/ServerTab'
import { ServerManageDialogs } from '../features/server-manage/Dialogs'
import { channelGroupKey, memberLabel, sectionKey, sectionLabel } from '../features/server-manage/helpers'
import type { ChannelGroup, MemberActionModal, PendingDeleteAction } from '../features/server-manage/types'
import { Button } from '@/components/ui/button'
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { toast } from 'sonner'
import { serverInitials } from '../layouts/app-layout/helpers'

// Stable empty reference: a space usually has no pending requests, so the
// selector must not mint a new array each render (that loops useSyncExternalStore).
const EMPTY_JOIN_REQUESTS: JoinRequestWithUser[] = []

export function ServerManagePage() {
  const { serverId } = useParams()
  const navigate = useNavigate()
  const location = useLocation()
  const numericServerId = Number(serverId)
  const selfIdentity = useConnectionStore((s) => s.identity)
  const setActiveServerId = useServersStore((s) => s.setActiveServerId)
  const standing = useSpaceStanding(Number.isFinite(numericServerId) ? numericServerId : null)
  const server = useServersStore((s) => s.servers.find((entry) => entry.id === numericServerId) ?? null)
  const members = useMembersStore((s) => s.membersByServer[numericServerId] ?? [])
  const joinRequests = useJoinRequestStore((s) => s.requestsByServer[numericServerId] ?? EMPTY_JOIN_REQUESTS)
  const channels = useChannelsStore((s) => s.channelsByServer[numericServerId] ?? [])
  const auditLogSupported = useAuditLogStore((s) => s.supported)
  const rolesSupported = useSpaceRolesStore((s) => s.supported)

  const [showEditServer, setShowEditServer] = useState(false)
  const [showDeleteServer, setShowDeleteServer] = useState(false)
  const [showCreateChannel, setShowCreateChannel] = useState(false)
  const [createChannelInitialSection, setCreateChannelInitialSection] = useState<string | null>(null)
  const [createChannelDialogSeed, setCreateChannelDialogSeed] = useState(0)
  const [editingChannel, setEditingChannel] = useState<Channel | null>(null)
  const [reorderingChannelId, setReorderingChannelId] = useState<number | null>(null)
  const [memberAction, setMemberAction] = useState<MemberActionModal | null>(null)
  const [pendingDeleteAction, setPendingDeleteAction] = useState<PendingDeleteAction | null>(null)
  const [deleteSubmitting, setDeleteSubmitting] = useState(false)
  const [showLeaveServer, setShowLeaveServer] = useState(false)
  const [invitePolicySaving, setInvitePolicySaving] = useState(false)
  const [discoverySaving, setDiscoverySaving] = useState(false)

  const isOwner = standing?.isOwner ?? false
  const canManageSpace = hasPermission(standing, MANAGE_SPACE)
  const canManageServerChannels = hasPermission(standing, MANAGE_CHANNELS)
  const canSeeBans = hasPermission(standing, BAN_MEMBERS)
  const canHandleRequests = hasPermission(standing, MANAGE_JOIN_REQUESTS)
  const showRoles = rolesSupported && hasPermission(standing, MANAGE_ROLES)
  const showAudit = auditLogSupported && hasPermission(standing, VIEW_AUDIT_LOG)

  const sortedMembers = useMemo(() => {
    const rolePriority: Record<ServerMemberWithUser['role'], number> = {
      Owner: 0,
      Moderator: 1,
      Member: 2,
    }

    return [...members].sort((left, right) => {
      const roleDelta = rolePriority[left.role] - rolePriority[right.role]
      if (roleDelta !== 0) return roleDelta
      return memberLabel(left).localeCompare(memberLabel(right), undefined, { sensitivity: 'base' })
    })
  }, [members])

  const sortedChannels = useMemo(
    () =>
      [...channels].sort((left, right) => {
        const sectionDelta = sectionKey(left.section).localeCompare(sectionKey(right.section))
        if (sectionDelta !== 0) return sectionDelta
        const positionDelta = left.position - right.position
        if (positionDelta !== 0) return positionDelta
        return left.id - right.id
      }),
    [channels],
  )

  const channelGroups = useMemo(() => {
    const grouped = new Map<string, ChannelGroup>()
    for (const channel of sortedChannels) {
      const key = channelGroupKey(channel)
      const current = grouped.get(key) ?? { key, section: channel.section, channels: [] }
      current.channels.push(channel)
      grouped.set(key, current)
    }

    const groups = [...grouped.values()]
    groups.sort((left, right) => sectionKey(left.section).localeCompare(sectionKey(right.section)))

    for (const group of groups) {
      group.channels.sort((left, right) => {
        const positionDelta = left.position - right.position
        if (positionDelta !== 0) return positionDelta
        return left.id - right.id
      })
    }

    return groups
  }, [sortedChannels])

  const firstMessageChannelId = useMemo(() => {
    const messageChannel = sortedChannels.find((channel) => channel.kind !== 'Voice')
    return messageChannel?.id ?? sortedChannels[0]?.id ?? null
  }, [sortedChannels])
  const serverHomePath = firstMessageChannelId ? `/app/${numericServerId}/${firstMessageChannelId}` : `/app/${numericServerId}`

  const closeMemberAction = () => setMemberAction(null)

  const updateInvitePolicy = async (nextPolicy: ServerInvitePolicy) => {
    if (!canManageSpace || !server || nextPolicy === server.invitePolicy) return
    setInvitePolicySaving(true)
    try {
      await reducers.setServerInvitePolicy(server.id, nextPolicy)
      toast.success('Invite permission updated')
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Could not update invite permission.'
      toast.error('Failed to update invite permission', { description: message })
    } finally {
      setInvitePolicySaving(false)
    }
  }

  const updateDiscovery = async (isDiscoverable: boolean, description: string | null) => {
    if (!canManageSpace || !server) return false
    setDiscoverySaving(true)
    try {
      await reducers.setServerDiscovery(server.id, isDiscoverable, description)
      toast.success('Discovery settings updated')
      return true
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Could not update discovery settings.'
      toast.error('Failed to update discovery', { description: message })
      return false
    } finally {
      setDiscoverySaving(false)
    }
  }

  const updateTags = async (tags: string[]) => {
    if (!canManageSpace || !server) return false
    setDiscoverySaving(true)
    try {
      await reducers.setServerTags(server.id, tags)
      return true
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Could not update tags.'
      toast.error('Failed to update tags', { description: message })
      return false
    } finally {
      setDiscoverySaving(false)
    }
  }

  const moveChannel = async (channelId: number, direction: -1 | 1) => {
    if (!canManageServerChannels || reorderingChannelId !== null) return

    setReorderingChannelId(channelId)
    try {
      await reducers.moveChannel(channelId, direction)
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Could not reorder channels.'
      toast.error('Failed to reorder channel', { description: message })
    } finally {
      setReorderingChannelId(null)
    }
  }

  const deleteChannel = (channel: Channel) => {
    if (!canManageServerChannels) return
    setPendingDeleteAction({ kind: 'channel', channel })
  }

  const deleteChannelGroup = (group: ChannelGroup) => {
    if (!canManageServerChannels || !server) return
    setPendingDeleteAction({ kind: 'section', group })
  }

  const openCreateChannelDialog = (section: string | null) => {
    setCreateChannelInitialSection(section)
    setCreateChannelDialogSeed((value) => value + 1)
    setShowCreateChannel(true)
  }

  const confirmDeleteAction = async () => {
    if (!pendingDeleteAction || !server || deleteSubmitting) return
    setDeleteSubmitting(true)
    try {
      if (pendingDeleteAction.kind === 'channel') {
        const { channel } = pendingDeleteAction
        await reducers.deleteChannel(channel.id)
        if (editingChannel?.id === channel.id) {
          setEditingChannel(null)
        }
        toast.success('Channel deleted')
      } else {
        const { group } = pendingDeleteAction
        await reducers.deleteChannelSection(server.id, group.section)
        if (editingChannel && group.channels.some((channel) => channel.id === editingChannel.id)) {
          setEditingChannel(null)
        }
        toast.success(`Deleted section "${sectionLabel(group.section)}"`)
      }
      setPendingDeleteAction(null)
    } catch (error) {
      const message = error instanceof Error
        ? error.message
        : pendingDeleteAction.kind === 'channel'
          ? 'Could not delete channel.'
          : 'Could not delete channel section.'
      toast.error(
        pendingDeleteAction.kind === 'channel' ? 'Failed to delete channel' : 'Failed to delete section',
        { description: message },
      )
    } finally {
      setDeleteSubmitting(false)
    }
  }

  if (!Number.isFinite(numericServerId) || !server) {
    return (
      <Card className="h-full border-border/70 bg-card/70">
        <CardHeader>
          <CardTitle>Space not found</CardTitle>
          <CardDescription>This space is unavailable or you no longer have access.</CardDescription>
        </CardHeader>
        <CardContent>
          <Button variant="outline" onClick={() => navigate('/app')}>
            Back to app
          </Button>
        </CardContent>
      </Card>
    )
  }

  if (standing === null) {
    return (
      <Card className="h-full border-border/70 bg-card/70">
        <CardHeader>
          <CardTitle>Loading permissions...</CardTitle>
          <CardDescription>Checking access to space management.</CardDescription>
        </CardHeader>
      </Card>
    )
  }

  if (!canOpenSpaceSettings(standing)) {
    return <Navigate to={serverHomePath} replace />
  }

  return (
    <>
      <Card className="h-full border-border/70 bg-card/70">
        <CardContent className="flex h-full min-h-0 flex-col gap-4 p-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <p className="text-xs uppercase tracking-wide text-muted-foreground">Space Panel</p>
              <div className="mt-0.5 flex items-center gap-2">
                <Avatar className="size-8 rounded-lg">
                  {server.iconUrl ? <AvatarImage src={server.iconUrl} alt={server.name} /> : null}
                  <AvatarFallback className="rounded-lg bg-primary/10 text-xs">{serverInitials(server.name)}</AvatarFallback>
                </Avatar>
                <h1 className="text-2xl font-semibold leading-tight">{server.name}</h1>
              </div>
              <p className="text-sm text-muted-foreground">Manage members, channels, and space settings in one place.</p>
            </div>
          </div>

          <Tabs defaultValue={(location.state as { tab?: string } | null)?.tab ?? 'server'} className="min-h-0 flex-1 overflow-hidden">
            <TabsList className="w-full">
              <TabsTrigger value="server" className="flex-1">Space</TabsTrigger>
              <TabsTrigger value="members" className="flex-1">Members</TabsTrigger>
              {canHandleRequests ? <TabsTrigger value="requests" className="flex-1 gap-1.5">
                Requests
                {joinRequests.length > 0 ? (
                  <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1 text-[10px] font-semibold text-primary-foreground">
                    {joinRequests.length}
                  </span>
                ) : null}
              </TabsTrigger> : null}
              <TabsTrigger value="channels" className="flex-1">Channels</TabsTrigger>
              {showRoles ? <TabsTrigger value="roles" className="flex-1">Roles</TabsTrigger> : null}
              {showAudit ? (
                <TabsTrigger value="audit" className="flex-1">Audit log</TabsTrigger>
              ) : null}
            </TabsList>

            <TabsContent value="members" className="min-h-0 flex-1">
              <MembersTab
                serverId={server.id}
                sortedMembers={sortedMembers}
                selfIdentity={selfIdentity}
                canSeeBans={canSeeBans}
                onSetMemberAction={setMemberAction}
              />
            </TabsContent>

            {canHandleRequests ? (
              <TabsContent value="requests" className="min-h-0 flex-1">
                <RequestsTab serverId={server.id} joinRequests={joinRequests} />
              </TabsContent>
            ) : null}

            <TabsContent value="channels" className="min-h-0 flex-1">
              <ChannelsTab
                sortedChannels={sortedChannels}
                channelGroups={channelGroups}
                canManageServerChannels={canManageServerChannels}
                reorderingChannelId={reorderingChannelId}
                onOpenCreateChannelDialog={openCreateChannelDialog}
                onDeleteChannelGroup={deleteChannelGroup}
                onMoveChannel={(channelId, direction) => {
                  void moveChannel(channelId, direction)
                }}
                onDeleteChannel={deleteChannel}
                onManageChannel={setEditingChannel}
              />
            </TabsContent>

            {showRoles ? (
              <TabsContent value="roles" className="min-h-0 flex-1">
                <RolesTab serverId={server.id} standing={standing} />
              </TabsContent>
            ) : null}

            {showAudit ? (
              <TabsContent value="audit" className="min-h-0 flex-1">
                <AuditLogTab serverId={server.id} />
              </TabsContent>
            ) : null}

            <TabsContent value="server" className="min-h-0 flex-1">
              <ServerTab
                server={server}
                isOwner={isOwner}
                canManageSpace={canManageSpace}
                invitePolicySaving={invitePolicySaving}
                discoverySaving={discoverySaving}
                onOpenEditServer={() => setShowEditServer(true)}
                onOpenDeleteServer={() => setShowDeleteServer(true)}
                onLeaveServer={() => setShowLeaveServer(true)}
                onUpdateInvitePolicy={(value) => {
                  void updateInvitePolicy(value)
                }}
                onUpdateDiscovery={updateDiscovery}
                onUpdateTags={updateTags}
              />
            </TabsContent>
          </Tabs>
        </CardContent>
      </Card>

      <ServerManageDialogs
        server={server}
        showEditServer={showEditServer}
        setShowEditServer={setShowEditServer}
        showDeleteServer={showDeleteServer}
        setShowDeleteServer={setShowDeleteServer}
        showCreateChannel={showCreateChannel}
        setShowCreateChannel={setShowCreateChannel}
        createChannelInitialSection={createChannelInitialSection}
        setCreateChannelInitialSection={setCreateChannelInitialSection}
        createChannelDialogSeed={createChannelDialogSeed}
        editingChannel={editingChannel}
        setEditingChannel={setEditingChannel}
        memberAction={memberAction}
        onCloseMemberAction={closeMemberAction}
        pendingDeleteAction={pendingDeleteAction}
        setPendingDeleteAction={setPendingDeleteAction}
        deleteSubmitting={deleteSubmitting}
        onConfirmDeleteAction={() => {
          void confirmDeleteAction()
        }}
        onServerDeleted={() => {
          setActiveServerId(null)
          navigate('/app')
        }}
        showLeaveServer={showLeaveServer}
        setShowLeaveServer={setShowLeaveServer}
        onServerLeft={() => {
          toast.success('Left space')
          navigate('/app')
        }}
      />
    </>
  )
}
