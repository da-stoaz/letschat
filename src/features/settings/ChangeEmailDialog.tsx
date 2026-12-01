import { useRef, useState } from 'react'
import { preventRepeatedSubmit } from '@/lib/preventRepeatedSubmit'
import { authServiceChangeEmail } from '../../lib/authService'
import { Label } from '@/components/ui/label'
import { Input } from '@/components/ui/input'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog'

export function ChangeEmailDialog({ currentEmail }: { currentEmail: string }) {
  const [open, setOpen] = useState(false)
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger render={<Button type="button" variant="outline" size="sm" />}>Change</DialogTrigger>
      <DialogContent className="sm:max-w-md">
        {/* Lives inside DialogContent so closing the dialog unmounts it and clears the fields. */}
        <ChangeEmailForm currentEmail={currentEmail} />
      </DialogContent>
    </Dialog>
  )
}

function ChangeEmailForm({ currentEmail }: { currentEmail: string }) {
  const [newEmail, setNewEmail] = useState('')
  const [currentPassword, setCurrentPassword] = useState('')
  const [sentTo, setSentTo] = useState<string | null>(null)
  const [isSending, setIsSending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const busy = useRef(false)
  const canSubmit = newEmail.trim().length > 0 && currentPassword.length > 0

  if (sentTo) {
    return <>
      <DialogHeader>
        <DialogTitle>Check your inbox</DialogTitle>
        <DialogDescription>
          We sent a link to <span className="font-medium text-foreground">{sentTo}</span>. Your email changes when you open
          it, within the next day. Until then, {currentEmail} stays on your account.
        </DialogDescription>
      </DialogHeader>
      <DialogFooter>
        <DialogClose render={<Button type="button" />}>Done</DialogClose>
      </DialogFooter>
    </>
  }

  return <>
    <DialogHeader>
      <DialogTitle>Change email</DialogTitle>
      <DialogDescription>We’ll send a confirmation link to the new address.</DialogDescription>
    </DialogHeader>
    <form
      className="space-y-3"
      onKeyDownCapture={preventRepeatedSubmit}
      onSubmit={async (event) => {
        event.preventDefault()
        if (busy.current || !canSubmit) return
        busy.current = true
        setError(null)
        setIsSending(true)
        try {
          await authServiceChangeEmail({ currentPassword, newEmail: newEmail.trim() })
          setSentTo(newEmail.trim())
        } catch (caught) {
          setError(caught instanceof Error ? caught.message : 'Could not change your email.')
        } finally {
          busy.current = false
          setIsSending(false)
        }
      }}
    >
      <div className="space-y-1.5">
        <Label htmlFor="new-email">New email</Label>
        <Input
          id="new-email"
          type="email"
          autoComplete="email"
          autoFocus
          value={newEmail}
          onChange={(e) => setNewEmail(e.target.value)}
        />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="change-email-password">Current password</Label>
        <Input
          id="change-email-password"
          type="password"
          autoComplete="current-password"
          value={currentPassword}
          onChange={(e) => setCurrentPassword(e.target.value)}
        />
      </div>
      {error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}
      <DialogFooter>
        <DialogClose render={<Button type="button" variant="outline" />}>Cancel</DialogClose>
        <Button type="submit" disabled={!canSubmit || isSending}>{isSending ? 'Sending…' : 'Send link'}</Button>
      </DialogFooter>
    </form>
  </>
}
