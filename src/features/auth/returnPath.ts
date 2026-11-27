/**
 * Where to go after sign-in (or after a reload restores the session): an
 * invitation, or an in-app deep link. Anything else falls back to `/app`.
 *
 * Paths only, from a strict charset: no scheme, no `//`, no backslash, no query
 * or `..`, so a crafted `?redirect=` can never leave the app.
 */
export function authReturnPath(search: string): string {
  const path = new URLSearchParams(search).get('redirect')
  if (!path) return '/app'
  if (/^\/invite\/[A-Za-z0-9_-]+$/.test(path)) return path
  return /^\/app(\/[A-Za-z0-9_-]+)*$/.test(path) ? path : '/app'
}

/** The `/auth` URL that brings the visitor back to `pathname` afterwards. */
export function authRedirectFor(pathname: string): string {
  return pathname === '/app' || pathname === '/app/' ? '/auth' : `/auth?redirect=${encodeURIComponent(pathname)}`
}
