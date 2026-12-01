import { useCallback, useEffect, useRef, useState } from 'react'
import { CameraIcon, Loader2Icon, LogOutIcon } from 'lucide-react'
import { reducers, signOut } from '../../lib/spacetimedb'
import { authServiceAccount, type AccountDetails } from '../../lib/authService'
import { uploadSingleFile } from '../../lib/uploads'
import { useSelfStore } from '../../stores/selfStore'
import { userInitials } from '../../layouts/app-layout/helpers'
import { toast } from 'sonner'
import { Label } from '@/components/ui/label'
import { Input } from '@/components/ui/input'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Skeleton } from '@/components/ui/skeleton'
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar'
import { ChangePasswordDialog } from './ChangePasswordDialog'
import { ChangeEmailDialog } from './ChangeEmailDialog'

const MAX_AVATAR_SIZE_BYTES = 10 * 1024 * 1024

/** Only shown when not "active": a signed-in account normally is. */
const STATUS_LABELS: Record<string, string> = {
  registered: 'Awaiting email confirmation',
  email_verified: 'Awaiting admin approval',
  disabled: 'Disabled',
  rejected: 'Rejected',
}

function formatMemberSince(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return date.toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' })
}

/** A label on the left, its value or action on the right. */
function Row({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="flex min-h-12 items-center justify-between gap-4 px-3 py-2">
      <div className="min-w-0">
        <p className="text-sm">{label}</p>
        {hint ? <p className="text-xs text-muted-foreground">{hint}</p> : null}
      </div>
      <div className="flex min-w-0 shrink-0 items-center justify-end gap-2 text-right text-sm text-muted-foreground">{children}</div>
    </div>
  )
}

export function AccountTab() {
  const user = useSelfStore((s) => s.user)

  const [displayName, setDisplayName] = useState(user?.displayName ?? '')
  const [avatarUrl, setAvatarUrl] = useState(user?.avatarUrl ?? '')
  const [savedProfile, setSavedProfile] = useState({ displayName: user?.displayName ?? '', avatarUrl: user?.avatarUrl ?? '' })
  const dirty = displayName !== savedProfile.displayName || avatarUrl !== savedProfile.avatarUrl
  const [avatarPreviewUrl, setAvatarPreviewUrl] = useState<string | null>(null)
  const [isSavingProfile, setIsSavingProfile] = useState(false)
  const [isUploadingAvatar, setIsUploadingAvatar] = useState(false)
  const [account, setAccount] = useState<AccountDetails | null>(null)
  // `null` while loading; the tab never blocks on this fetch — a failure just
  // degrades the read-only rows to what the SpacetimeDB user row already knows.
  const [accountError, setAccountError] = useState<string | null>(null)
  const [isSigningOut, setIsSigningOut] = useState(false)
  const avatarInputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    let active = true
    void authServiceAccount()
      .then((details) => {
        if (active) setAccount(details)
      })
      .catch(() => {
        if (active) setAccountError("Couldn't load your account details.")
      })
    return () => {
      active = false
    }
  }, [])

  // The effect below revokes the previous blob URL on every change and on
  // unmount, so the updaters stay pure (StrictMode runs updaters twice — a
  // createObjectURL inside one leaks a blob per double-invoke).
  const clearAvatarPreview = useCallback(() => {
    setAvatarPreviewUrl(null)
  }, [])

  const handleAvatarFilePicked = useCallback((file: File | null) => {
    if (!file) return
    if (!file.type.startsWith('image/')) {
      toast.error('Please select an image file.')
      return
    }
    if (file.size > MAX_AVATAR_SIZE_BYTES) {
      toast.error('Profile picture is too large. Max size is 10 MB.')
      return
    }

    setIsUploadingAvatar(true)
    void uploadSingleFile(file, { kind: 'avatar' })
      .then((uploaded) => {
        // In storage, but not on the profile until Save: the save bar says so.
        setAvatarUrl(uploaded.storageKey)
        setAvatarPreviewUrl(URL.createObjectURL(file))
      })
      .catch((error) => {
        toast.error(error instanceof Error ? error.message : 'Could not upload profile picture.')
      })
      .finally(() => {
        setIsUploadingAvatar(false)
      })
  }, [])

  useEffect(
    () => () => {
      if (avatarPreviewUrl?.startsWith('blob:')) URL.revokeObjectURL(avatarPreviewUrl)
    },
    [avatarPreviewUrl],
  )

  const profileDisplayName = displayName.trim() || user?.displayName || user?.username || 'No display name'
  const avatarSrc = avatarPreviewUrl ?? avatarUrl
  const isLoadingAccount = account === null && accountError === null
  const username = account?.username ?? user?.username

  return (
    <div className="space-y-6">
      <section className="space-y-2">
        <h2 className="text-sm font-medium">Profile</h2>
        <form
          className="space-y-4 rounded-lg border border-border/70 p-4"
          onSubmit={async (event) => {
            event.preventDefault()
            setIsSavingProfile(true)
            try {
              await reducers.updateProfile(displayName || null, avatarUrl.trim())
              setSavedProfile({ displayName, avatarUrl })
              clearAvatarPreview()
              toast.success('Profile updated')
            } catch (error) {
              toast.error(error instanceof Error ? error.message : 'Could not save profile.')
            } finally {
              setIsSavingProfile(false)
            }
          }}
        >
          <input
            ref={avatarInputRef}
            type="file"
            accept="image/*"
            className="hidden"
            onChange={(event) => {
              const file = event.target.files?.[0] ?? null
              event.currentTarget.value = ''
              handleAvatarFilePicked(file)
            }}
          />
          <div className="flex items-start gap-4">
            <div className="flex shrink-0 flex-col items-center gap-1">
              <button
                type="button"
                className="group relative rounded-full focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-wait"
                aria-label="Change profile picture"
                disabled={isUploadingAvatar}
                onClick={() => avatarInputRef.current?.click()}
              >
                <Avatar className="size-16 rounded-full">
                  {avatarSrc ? <AvatarImage src={avatarSrc} alt={profileDisplayName} /> : null}
                  <AvatarFallback className="rounded-full bg-primary/10 text-lg">{userInitials(profileDisplayName)}</AvatarFallback>
                </Avatar>
                <span className="absolute inset-0 flex items-center justify-center rounded-full bg-black/50 text-white opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100 group-disabled:opacity-100">
                  {isUploadingAvatar ? <Loader2Icon className="size-5 animate-spin" /> : <CameraIcon className="size-5" />}
                </span>
              </button>
              {avatarSrc && !isUploadingAvatar ? (
                <Button
                  type="button"
                  variant="link"
                  size="sm"
                  className="h-auto px-0 text-xs text-muted-foreground"
                  onClick={() => {
                    clearAvatarPreview()
                    setAvatarUrl('')
                  }}
                >
                  Remove
                </Button>
              ) : null}
            </div>

            <div className="min-w-0 flex-1 space-y-1.5">
              <Label htmlFor="settings-display-name">Display name</Label>
              <Input
                id="settings-display-name"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                placeholder={username ?? 'Display name'}
              />
              {username ? <p className="text-xs text-muted-foreground">Shown instead of @{username}.</p> : null}
            </div>
          </div>

          {dirty ? (
            <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border/70 pt-3">
              <p role="status" className="mr-auto text-sm text-muted-foreground">Unsaved changes</p>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={isSavingProfile || isUploadingAvatar}
                onClick={() => {
                  setDisplayName(savedProfile.displayName)
                  setAvatarUrl(savedProfile.avatarUrl)
                  clearAvatarPreview()
                }}
              >
                Discard
              </Button>
              <Button type="submit" size="sm" disabled={isSavingProfile || isUploadingAvatar}>
                {isSavingProfile ? 'Saving…' : 'Save changes'}
              </Button>
            </div>
          ) : null}
        </form>
      </section>

      <section className="space-y-2">
        <h2 className="text-sm font-medium">Account</h2>
        <div className="divide-y divide-border/70 rounded-lg border border-border/70">
          <Row label="Username">{username ? `@${username}` : '—'}</Row>
          <Row label="Email">
            {isLoadingAccount ? (
              <Skeleton className="h-4 w-44" />
            ) : account ? (
              <>
                <span className="truncate">{account.email || 'No email on file'}</span>
                {account.email && !account.emailConfirmed ? <Badge variant="outline" className="text-[10px]">Unconfirmed</Badge> : null}
                <ChangeEmailDialog currentEmail={account.email} />
              </>
            ) : (
              <span className="text-xs">{accountError}</span>
            )}
          </Row>
          <Row label="Member since">
            {isLoadingAccount ? <Skeleton className="h-4 w-28" /> : account ? formatMemberSince(account.createdAt) : '—'}
          </Row>
          {account && account.status !== 'active' ? (
            <Row label="Status"><Badge variant="outline">{STATUS_LABELS[account.status] ?? account.status}</Badge></Row>
          ) : null}
        </div>
        <p className="text-xs text-muted-foreground">Usernames can’t be changed.</p>
      </section>

      <section className="space-y-2">
        <h2 className="text-sm font-medium">Sign-in</h2>
        <div className="divide-y divide-border/70 rounded-lg border border-border/70">
          <Row label="Password"><ChangePasswordDialog /></Row>
          <Row label="Sign out" hint="Signs out on this device only.">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={isSigningOut}
              onClick={async () => {
                setIsSigningOut(true)
                try {
                  await signOut()
                  window.location.assign('/auth')
                } catch (caught) {
                  toast.error(caught instanceof Error ? caught.message : 'Could not sign out.')
                  setIsSigningOut(false)
                }
              }}
            >
              <LogOutIcon className="size-4" />
              {isSigningOut ? 'Signing out…' : 'Sign out'}
            </Button>
          </Row>
        </div>
      </section>
    </div>
  )
}
