import { useMemo, useState } from 'react'
import { reducers } from '../lib/spacetimedb'
import { useChannelsStore } from '../stores/channelsStore'
import { useSpaceRolesStore } from '../stores/spaceRolesStore'
import type { SpaceRole } from '../types/domain'
import { DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Label } from '@/components/ui/label'
import { Input } from '@/components/ui/input'
import { Button } from '@/components/ui/button'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'

const NO_ROLES: SpaceRole[] = []
const NO_IDS: number[] = []
const SECTION_NONE_VALUE = '__none__'
const SECTION_NEW_VALUE = '__new__'
const EXISTING_SECTION_PREFIX = 'existing:'

function encodeSectionValue(section: string): string {
  return `${EXISTING_SECTION_PREFIX}${section}`
}

function decodeSectionValue(value: string): string | null {
  return value.startsWith(EXISTING_SECTION_PREFIX) ? value.slice(EXISTING_SECTION_PREFIX.length) : null
}

function sectionSelectionLabel(value: string): string {
  if (value === SECTION_NONE_VALUE) return 'No section'
  if (value === SECTION_NEW_VALUE) return 'Create new section...'
  return decodeSectionValue(value) ?? 'Choose section'
}

async function retryOnceOnInstanceFatal<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation()
  } catch (error) {
    const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase()
    if (!message.includes('fatal error')) {
      throw error
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 250)
    })
    return operation()
  }
}

export function EditChannelModal({
  channelId,
  currentName,
  currentModeratorOnly,
  currentSection,
  onClose,
}: {
  channelId: number
  currentName: string
  currentModeratorOnly: boolean
  currentSection: string | null
  onClose: () => void
}) {
  const channelsByServer = useChannelsStore((s) => s.channelsByServer)
  const serverChannels = useMemo(() => {
    for (const channels of Object.values(channelsByServer)) {
      if (channels.some((channel) => channel.id === channelId)) {
        return channels
      }
    }
    return []
  }, [channelId, channelsByServer])
  const existingSections = useMemo(() => {
    const unique = new Set<string>()
    for (const channel of serverChannels) {
      const normalized = channel.section?.trim()
      if (normalized) unique.add(normalized)
    }
    const normalizedCurrent = currentSection?.trim()
    if (normalizedCurrent) unique.add(normalizedCurrent)
    return [...unique].sort((left, right) => left.localeCompare(right, undefined, { sensitivity: 'base' }))
  }, [currentSection, serverChannels])

  const initialSelection =
    currentSection && currentSection.trim().length > 0 ? encodeSectionValue(currentSection.trim()) : SECTION_NONE_VALUE

  const [name, setName] = useState(currentName)
  const [moderatorOnly, setModeratorOnly] = useState(currentModeratorOnly)
  // Servers with roles restrict a channel to chosen roles instead of a moderator flag.
  const rolesSupported = useSpaceRolesStore((s) => s.supported)
  const spaceRoles = useSpaceRolesStore((s) => {
    const serverId = serverChannels[0]?.serverId
    return serverId === undefined ? NO_ROLES : s.rolesByServer[serverId] ?? NO_ROLES
  })
  const currentAllowed = useSpaceRolesStore((s) => s.channelAccess[channelId] ?? NO_IDS)
  const [allowed, setAllowed] = useState<number[]>(currentAllowed)
  const [sectionSelection, setSectionSelection] = useState<string>(initialSelection)
  const [newSectionName, setNewSectionName] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  return (
    <form
      className="space-y-4"
      onSubmit={async (event) => {
        event.preventDefault()
        if (submitting) return
        setSubmitting(true)
        setError(null)
        try {
          if (sectionSelection === SECTION_NEW_VALUE && newSectionName.trim().length === 0) {
            setError('Enter a name for the new section.')
            return
          }
          const trimmedName = name.trim()
          const nameChanged = trimmedName !== currentName
          const moderatorOnlyChanged = moderatorOnly !== currentModeratorOnly
          const existingSection = decodeSectionValue(sectionSelection)
          const resolvedSection =
            sectionSelection === SECTION_NONE_VALUE ? null
            : sectionSelection === SECTION_NEW_VALUE ? newSectionName.trim() || null
            : existingSection
          const sectionChanged = (resolvedSection ?? '').trim() !== (currentSection ?? '').trim()

          if (sectionChanged) {
            await retryOnceOnInstanceFatal(() => reducers.setChannelSection(channelId, resolvedSection))
          }
          const legacyAccess = moderatorOnlyChanged && !rolesSupported
          if (nameChanged || legacyAccess) {
            await reducers.updateChannel(channelId, {
              name: nameChanged ? trimmedName : undefined,
              moderatorOnly: legacyAccess ? moderatorOnly : undefined,
            })
          }
          const allowedChanged = [...allowed].sort().join() !== [...currentAllowed].sort().join()
          if (rolesSupported && (moderatorOnlyChanged || (moderatorOnly && allowedChanged))) {
            await reducers.setChannelAccess(channelId, moderatorOnly ? allowed : null)
          }
          onClose()
        } catch (e) {
          const message = e instanceof Error ? e.message : 'Could not update channel.'
          setError(message)
        } finally {
          setSubmitting(false)
        }
      }}
    >
      <DialogHeader>
        <DialogTitle>Edit Channel</DialogTitle>
      </DialogHeader>
      <div className="space-y-2">
        <Label htmlFor="edit-channel-name">Channel name</Label>
        <Input
          id="edit-channel-name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          required
          minLength={1}
          maxLength={100}
        />
      </div>
      <div className="space-y-2">
        <Label htmlFor="edit-channel-section">Section</Label>
        <Select value={sectionSelection} onValueChange={(value) => setSectionSelection(value ?? SECTION_NONE_VALUE)}>
          <SelectTrigger id="edit-channel-section" className="w-full">
            <SelectValue>{sectionSelectionLabel(sectionSelection)}</SelectValue>
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={SECTION_NONE_VALUE}>No section</SelectItem>
            {existingSections.map((section) => (
              <SelectItem key={section} value={encodeSectionValue(section)}>
                {section}
              </SelectItem>
            ))}
            <SelectItem value={SECTION_NEW_VALUE}>Create new section...</SelectItem>
          </SelectContent>
        </Select>
        {sectionSelection === SECTION_NEW_VALUE ? (
          <>
          <Label htmlFor="edit-section-name">New section name</Label>
          <Input
            id="edit-section-name"
            value={newSectionName}
            onChange={(event) => setNewSectionName(event.target.value)}
            maxLength={40}
            placeholder="Section name"
          />
          </>
        ) : null}
      </div>
      <div className="space-y-2 rounded-lg border border-border/70 bg-muted/25 px-3 py-2">
        <div className="flex items-center justify-between">
          <Label htmlFor="edit-channel-mod-only">{rolesSupported ? 'Restricted to roles' : 'Moderator only'}</Label>
          <Switch
            id="edit-channel-mod-only"
            checked={moderatorOnly}
            onCheckedChange={(on) => {
              setModeratorOnly(on)
              // Start where the old switch did: the Moderator role.
              const moderator = spaceRoles.find((role) => role.legacyModerator)
              if (on && allowed.length === 0 && moderator) setAllowed([moderator.id])
            }}
          />
        </div>
        {rolesSupported && moderatorOnly ? (
          <div className="space-y-1 border-t border-border/60 pt-2">
            {spaceRoles.map((role) => (
              <label key={role.id} className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  className="size-4 accent-primary"
                  checked={allowed.includes(role.id)}
                  onChange={(event) =>
                    setAllowed((ids) => (event.target.checked ? [...ids, role.id] : ids.filter((id) => id !== role.id)))}
                />
                <span className="size-2.5 rounded-full bg-muted-foreground" style={role.color ? { background: role.color } : undefined} />
                {role.name}
              </label>
            ))}
            <p className="text-xs text-muted-foreground">Members with Manage channels always see it.</p>
          </div>
        ) : null}
      </div>
      {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
      <div className="flex items-center justify-end gap-2">
        <Button type="button" variant="outline" onClick={onClose}>
          Cancel
        </Button>
        <Button type="submit" disabled={submitting}>{submitting ? 'Saving…' : 'Save'}</Button>
      </div>
    </form>
  )
}
