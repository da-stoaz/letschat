# LetsChat codebase map

> Architecture baseline reviewed 2026-11-19 at version 1.7.0.
>
> This document describes the current system. Security findings and feature
> gaps belong in `Findings/BUG_ANALYSIS.md`, so they cannot silently turn this map into
> another stale backlog.

## System at a glance

| Layer | Technology | Authority |
|---|---|---|
| Client | React 19, TypeScript, Vite, Tailwind CSS 4, Zustand | Presentation and local cache only |
| Desktop | Tauri 2 | Native shell, packaging and signed self-updates |
| Control plane | .NET 10, ASP.NET Core Identity, PostgreSQL | Accounts, sessions, OIDC, administration, upload grants, LiveKit grants, video processing |
| Chat edge | Caddy (`chat-edge`) | Allowlist in front of core-api's chat gateway |
| Chat data plane | SpacetimeDB 2.10, Rust module | Chat records and authorization for every reducer call |
| Media plane | LiveKit | Ephemeral voice/video rooms |
| Object storage | MinIO-compatible S3 (Silo image) | Attachment bytes and derived video files; access is brokered by `core-api` |
| Archive | .NET worker | Mirrors every durable SpacetimeDB table into a PostgreSQL archive database |
| Public site | Astro | Static marketing and self-hosting documentation |

```text
React/Tauri client
  ├─ HTTPS ─────────────────> core-api ─────> PostgreSQL (accounts, uploads)
  │                             ├───────────> MinIO (presigning, video jobs)
  │                             └─ token ───> LiveKit
  ├─ WebSocket + OIDC JWT ──> chat-edge ─> core-api gateway ─> SpacetimeDB
  │                             └─ subscription updates ─> client stores
  ├─ signed PUT/GET ────────> MinIO
  └─ WebRTC media ──────────> LiveKit

archive-worker: SpacetimeDB archive views ─> PostgreSQL (archive database)
```

`core-api` is the only supported identity/control-plane backend. References to
the former Rust `auth-service` describe legacy data migration, not a runtime
choice.

## Data ownership

| Data | Owner | Notes |
|---|---|---|
| Accounts, password hashes, roles, sessions, registration policy | PostgreSQL via `core-api` | ASP.NET Core Identity; Argon2id password hashes |
| OIDC signing key | Deployment secret consumed by `core-api` | Public key is published through the issuer's JWKS endpoint |
| Servers, memberships, channels, messages, social graph, presence | SpacetimeDB | Mutations happen only through Rust reducers; the archive worker keeps a copy of the 14 durable tables in PostgreSQL |
| Upload registry, reservations and quotas | PostgreSQL via `core-api` | Pending grants reserve quota before upload confirmation |
| Attachment bytes | MinIO | Objects are private; clients receive short-lived presigned URLs |
| Video posters and HLS renditions | MinIO, tracked in PostgreSQL | Derived from an original, share its read rule, count toward storage quotas and are deleted with it |
| Device preferences (audio devices, volumes, notifications) | Client `localStorage` | Never sent to the server |
| Voice/video state | LiveKit plus SpacetimeDB presence | LiveKit transports media; reducers model app-visible participation |

The client is never an authorization authority. UI checks improve usability;
the corresponding API action or reducer must independently authenticate and
authorize the caller.

## Repository map

```text
core-api/
  src/CoreApi/             control-plane service, Razor admin UI, public
                           landing, download and invite pages
  tests/CoreApi.Tests/     endpoint, service, security and archive-worker tests
  tools/CoreApi.Migrator/  legacy SQLite-to-PostgreSQL rescue tool
server/                    SpacetimeDB schema, reducers, and Rust tests
src/
  features/                product feature UI
  generated/               generated SpacetimeDB bindings; never hand-edit
  lib/                     auth, uploads, LiveKit, Tauri, and DB integration
  stores/                  Zustand projections of server state
src-tauri/                 native commands, capabilities, updater and packaging
archive-worker/            .NET archive replication and rebuild process
deploy/                    Caddy ingress, web client image, example configs
livekit/, spacetimedb/     mounted production configuration
tests/
  ui/                      frontend unit tests outside src/
  security/                black-box tests against a disposable stack
  compatibility/           released-client/backend compatibility matrix
  load/                    archive throughput and rebuild benchmarks
  rtc/                     voice transport regression in Docker + Chrome
site/                      static Astro site
docs/                      architecture, security, deployment, and feature backlog
Findings/                  detailed audits and remediation register
scripts/                   versioning, updater feed, and dependency helpers
docker-compose.dev.yml     local dependencies
docker-compose.prod.base.yml
docker-compose.prod.tunnel.yml
docker-compose.prod.caddy.yml
docker-compose.prod.nas.yml
```

## Core request flows

### Sign-in and SpacetimeDB identity

1. The client discovers the deployment through
   `/.well-known/letschat.json`.
2. `core-api` authenticates the account and returns a revocable application
   session plus an OIDC access token.
3. The SDK exchanges the OIDC token for a single-use gateway ticket. The gateway
   checks current PostgreSQL account access before proxying the socket to
   SpacetimeDB, which validates the original token against the issuer and JWKS.
4. The module maps the trusted token subject to its `User` row. Reducers reject
   callers without the required membership, role, friendship, or ownership.
5. Credential/status changes close revoked public sockets, including their
   subscriptions and procedures. Periodic checks catch external changes and
   expiry. Module access state is replayed from PostgreSQL after outages.

### Chat mutation and synchronization

1. The client invokes a generated reducer binding.
2. The Rust reducer validates identity and permissions, then writes atomically.
3. SpacetimeDB subscriptions deliver committed rows to the client.
4. Zustand stores project those rows for React. They are a cache, not a second
   source of truth.

Messages initially synchronize in bounded windows and older history is loaded
through explicit pagination procedures.

History pages use an exclusive `(sent_at, id)` cursor. The client preserves the
server's microseconds in ISO strings, and views, pages and stores share that
ordering. The additive `load_older_*_messages_page` procedures handle timestamp
ties; original timestamp-only procedures remain for released clients. New clients
fall back only on the older module's `No such procedure` response. Complete paging
across equal timestamps requires both the updated client and module.

Backfilled channel/DM rows are revalidated by ID in batches of at most 200.
Each connection starts a refresh after its initial subscription applies, then
five seconds after each completed cycle; returning to a visible tab also
refreshes. The `refresh_channel_messages` / `refresh_direct_messages` /
`refresh_group_messages` procedures
recheck read access and use primary-key lookups. Edits and deletion flags replace
cached values; absent or inaccessible IDs remove them. Live rows win overlapping
updates, and stopped connections cannot apply late refresh or paging replies.
No requests are sent without backfill. Failed requests retain the cache for retry.
Older modules without these additive procedures keep their previous behavior
until upgraded and reconnected. Cost scales with loaded history; scope revisions
are the next step if periodic reads become expensive.

### Account settings

Pending registrations can correct their email after password verification,
including from the blocked-login screen. Admin user details also support email
changes. Both paths preserve account identity, require confirmation of the new
address, and revoke old confirmation links and tokens; see `core-api/README.md`.

The client separates account identity, password and email changes, connection
details, notification preferences, and call devices and audio into Account,
Connection, Notifications, and Voice & video tabs. Private account metadata such as email comes from the
session-authenticated `/auth/account` endpoint; chat profile data remains owned
by SpacetimeDB. This keeps PostgreSQL account data out of public chat views.

### Attachments

1. `/uploads/request` validates and encodes the requested scope, size, MIME
   metadata, and daily quota while reserving the declared bytes in a locked
   PostgreSQL transaction. The owning chat reducer validates that scope again
   when the object is attached.
2. The client uploads directly to MinIO using signed, exact-`Content-Length`
   PUTs. Files up to the configured part size use one PUT; larger files use
   numbered S3 multipart PUTs below Cloudflare's per-request cap. Core API
   checks MinIO's part list before completing the object.
3. `/uploads/confirm` verifies the stored object, atomically converts the
   reservation into confirmed quota, and retains a confirmed-object registry
   row. The object therefore never becomes unknown after confirmation.
4. SpacetimeDB maintains normalized object references in the same transaction
   as message, DM, avatar, or space-icon changes. A fail-closed collector adopts
   legacy MinIO inventory, then an admin-only reducer atomically claims only
   unreferenced keys. Reference creation rejects claimed keys, closing the race
   between the cleanup decision and MinIO deletion. A protected claim view must
   return its authorization/readiness sentinel before Core API deletes anything.
   Failed storage deletion retains the registry row and claim for retry.
5. Confirmed videos queue two jobs. `VideoThumbnailWorker` renders
   `{videoKey}.thumb.jpg` with ffmpeg via range reads; chat renders that poster
   and mounts the player only on click. `VideoPlaybackWorker` encodes HLS
   renditions (up to 720p and 1080p) under `derived/hls/`. Both run sandboxed
   ffmpeg (see `SECURITY.md`); the original stays playable while processing or
   if conversion fails. Limits and player behavior are in `core-api/README.md`.
6. Download endpoints re-check channel or DM access before returning a
   short-lived URL. `/uploads/video-playback` does the same, then returns a
   one-hour, video-scoped playlist grant whose segments are signed MinIO URLs.
7. A background sweeper aborts expired multipart sessions or removes expired
   single-PUT objects before releasing their reservations. MinIO's stale-upload
   cleanup is the fallback for an initiation crash before the upload ID is saved.

Default limits: 500 MiB per attachment, 64 MiB per multipart part, 10 MiB per
avatar/space icon, and 2 GiB of uploads per user per UTC day. Daily, per-user
stored, and installation stored limits are runtime admin settings, seeded once
from `.env`; the stored limits default to unlimited. `/uploads/request` locks the
config row across users and reserves against both daily usage and retained
confirmed-plus-pending bytes. A bucket inventory must finish before stored
limits are enforced. Failed storage deletion keeps the registry row charged;
MinIO volume exhaustion is reported separately from configured quotas. Space-
specific limits and download resume remain in `.claude/plans/object-storage.md`.

### Voice and video

`core-api` issues LiveKit grants only after checking SpacetimeDB presence and
room scope. Media then travels through LiveKit; app-visible join/leave and
control state is maintained through the SpacetimeDB module.

Joining writes the presence row first, because the token check needs it. Until the
client reports its state at the end of the join, `voice_connecting` keeps that row
out of everyone else's `my_*_voice_participants` view, so nobody appears in a call
they are still connecting to. Entries expire after 25 seconds: apps before 1.15
only claim presence again after a database reconnect and never report.

Screen-sharing options persist with media-device preferences and are shared by
channel and direct calls. Auto permits up to 1080p/60 FPS with balanced network
adaptation; explicit 720p/30, 720p/60, 1080p/15, 1080p/30 and 1080p/60 profiles
set both capture and encoding limits. 60 FPS profiles prioritize frame rate,
while slower profiles preserve resolution. VP8 simulcast provides lower layers;
adaptive subscriptions and dynacast avoid sending unused quality layers.
Screen audio is opt-in, uses stereo Opus at up to 96 kbit/s without speech
processing, and depends on the capture source/browser's audio support.
The screen-share button opens one menu for quality and audio, then opens the
browser's native source picker for window/screen selection. While sharing,
the same button stops directly.

Noise suppression runs locally on the microphone through lazily loaded RNNoise
(default) or DeepFilterNet3 AudioWorklets at 48 kHz. The model selection persists
in Audio settings and is also available from the call popover. Both models' assets
ship with the client; no Cloud license, external model host or cross-origin
isolation is required. DeepFilterNet's model/WASM only loads when selected; its
worklet reports model readiness, runtime errors and sustained CPU overload. The
app-shell owner reapplies the selected model when the microphone changes or the
user switches filters, restores raw audio on failure, and reports runtime status
separately from the persisted preference. The first publish in a call goes through
`enableMicrophone`, which attaches the filter and lets it settle for half a second
before anyone can hear the microphone. Each processor owns and closes its
AudioContext so its WASM memory can be released after switching or hanging up.

Call playback has device-local, persisted master volume and separate voice/stream
levels per participant (0–200%, with 100% unchanged). The app-shell audio renderer
applies their product through Web Audio gain to each remote track in channels and
DMs, then plays the processed stream through the selected HTML audio output sink.
The tracks share one playback context, closed when the last track leaves.
Deafen temporarily silences both sources
without changing the saved levels. Call docks, call options and Audio settings
expose master volume. Per-person levels live on the person: right-clicking (or
long-pressing) someone in your current call, on a call tile, sidebar avatar or member
list row, opens a context menu with their voice and, while they share audio, stream
volume. Reconnected tracks reuse the same participant preferences.

App sounds go through `src/lib/sounds.ts`, which applies the saved switches,
volume, output device and the rule that deafened people hear only their own
control cues. `src/features/voice/callSounds.ts` follows the call and presence
stores for joining, leaving, screen sharing and ringback; a lost connection waits 2 s so
a presence flap stays silent, while a hang-up reported by LiveKit plays at once. Mute, deafen and camera cues come from
`useVoiceControlActions`, never from track events, because switching devices also
toggles tracks. `notify()` plays the notification cue, so OS and browser
notifications are always shown silently. The files are synthesized by
`scripts/generate-sounds.ts`: edit and rerun it instead of the WAVs.

### Instance administration and space discovery

ASP.NET Core Identity's `Admin` role is authoritative for human instance
administrators. `AdminRoleService` mirrors each grant or revocation to the
SpacetimeDB `User.is_admin` projection; if that write fails, it rolls the Core
role back and restores the previous module value when possible. Independently,
the persisted module-owner identity is the infrastructure bootstrap admin, so
the first public registration never gains control of the instance.

Chat-domain policy stays in SpacetimeDB, where reducers can enforce it without
trusting the client. The `SystemSettings` singleton holds the space-creation
policy (`Anyone` by default or `AdminsOnly`). Discoverability is owner opt-in;
owners may set a short description and tags and may list at most ten spaces.
An `Everyone` space supports direct join, while a `ModeratorsOnly` space uses a
moderator-reviewed join request. Non-members receive only the scoped discovery
metadata and aggregate member count, not the space's membership rows.

Space permissions come from per-space roles (`space_role`, `space_member_role`,
`channel_role_access`; rules in `server/src/permissions.rs`, mirrored for UX in
`src/lib/permissions.ts`). Every space has a built-in Moderator role, and
`ServerMember.role` keeps mirroring it so clients from before roles still show
moderators. Spaces created before roles get that role from
`migrate_space_roles`, which core-api calls once at startup; until then a
`Moderator` member keeps the old moderator permissions through a fallback.

### Invite links

A shared invite is `https://<auth host>/invite/<token>`, advertised as `invite`
in discovery. core-api renders that page for link unfurlers: the space name
only for a live invite open to anyone (the module's `invite_preview`
procedure), a generic card otherwise. It offers the desktop deep link
`letschat://join?…&i=<token>` and, when the instance hosts the web client,
"Continue in browser". Joining still goes through the module's invite reducers.

### Desktop updates and client compatibility

Discovery declares `serverVersion`, `recommendedClient`, `minClient` and a
compiled-in `clientProtocol`. The client refuses to connect below `minClient`
or with another protocol. The desktop app (1.6.5 and later) offers the highest
`recommendedClient` among its saved servers, never a newer release. It fetches
exactly that release's feed from GitHub Releases, verifies the signed package,
and installs only after the user restarts (`src/lib/appUpdates.ts`,
`src-tauri/src/main.rs`). Release CI writes the feed after every platform
build. See `tests/compatibility/README.md` for the release policy.

core-api also serves a public landing page at `/` and `/downloads/{os}`, which
streams operator-hosted installers from `wwwroot/downloads/` or redirects to the
recommended GitHub release.

### Archiving

The archive worker (.NET) subscribes to the module's gated `archive_*` views
with its own registered identity and mirrors every durable table into the
PostgreSQL `archive` database in real time. In rebuild mode it restores those
rows after a destructive migration; see `DEPLOYMENT.md`. It is an operator
component and must not be exposed as a public endpoint.

## SpacetimeDB schema groups

The authoritative definitions live in `server/src/schema.rs`. Major groups are:

- configuration and ids: `SystemSettings`, `ArchiveService`, `IdCounter`
- identity and communities: `User`, `Server`, `ServerMember`, `Ban`,
  `JoinRequest`, `Invite`, `DmServerInvite`
- chat: `Channel`, `Message`, `PinnedMessage`, `DirectMessage`, `ReadState`
- group DMs: `GroupConversation`, `GroupMember`, `GroupMessage`
- social and ephemeral state: `Friend`, `Block`, `PresenceState`,
  `TypingState`
- calls: `VoiceParticipant`, `DmVoiceParticipant`, `GroupVoiceParticipant`

Group DMs hold 3–10 accepted friends. Typing and read state use the scope
`group:<id>`, which is also the LiveKit room name and the E2EE conversation id;
attachments use `uploads/grp/<id>/<uploader>/<file>`. The client subscribes to
the four `my_group*` views in a second, optional subscription so it still
connects to a module from before groups (the Groups section then stays hidden).
Group calls use the LiveKit room `group:<id>` and share the voice session with
space voice channels (one call at a time); presence, token and the LiveKit
reconciler gate them exactly like channel calls. Starting a call posts a
`call_started` system message; there is no ringing.

After changing the schema or reducer signatures, republish and regenerate the
TypeScript bindings:

```bash
bun run spacetime:publish
bun run spacetime:generate
```

## Runtime topology

Local development uses `docker-compose.dev.yml` for PostgreSQL, SpacetimeDB,
MinIO, and LiveKit while `core-api` and the client normally run on the host.

Production combines `docker-compose.prod.base.yml` with exactly one ingress
overlay:

- `docker-compose.prod.tunnel.yml` for Cloudflare Tunnel
- `docker-compose.prod.caddy.yml` for direct Caddy TLS

`docker-compose.prod.nas.yml` is an optional addition that keeps MinIO's files on
an NFS share.

The base stack contains PostgreSQL, `core-api`, SpacetimeDB (with its config
init), `chat-edge`, `module-init`, MinIO (the MinIO-compatible Silo image) with
`minio-init`, LiveKit, the archive worker, and the web client. Configuration
files are inline (`configs:` or `LIVEKIT_CONFIG`), and each service that reads
an inline file carries its content as the `letschat.config` label so Compose
recreates it when the content changes; `deploy/caddy/test_config.py` enforces
that. Release CI attaches the Compose files and `.env` templates to each
release. `LETSCHAT_COMPOSE_REVISION` (base file) must equal
`VersionInfo.ComposeRevision` and rise with any production Compose change;
`version-check.yml` enforces both, and core-api warns when they differ at runtime. The admin listener is separate
from the public API listener and is bound to loopback by the documented compose
configuration. See `DEPLOYMENT.md` for the exact ports and bootstrap procedure.

## Verification map

| Changed area | Minimum relevant checks |
|---|---|
| Frontend/client integration | `bun run build`, `bun run lint`, `bun run test:unit` |
| `core-api`, `archive-worker` | `bun run core-api:test`, `dotnet format core-api/CoreApi.slnx --verify-no-changes` |
| SpacetimeDB module | `cargo test --manifest-path server/Cargo.toml` plus regenerated bindings |
| Tauri Rust | `cargo check --manifest-path src-tauri/Cargo.toml` |
| Security boundary | Relevant unit tests plus `bun run test:security` against its required stack |
| Compose/deployment | `docker compose ... config` for the affected base and overlay; `python3 deploy/caddy/test_config.py` for Caddy; `python3 tests/nas/run.py` for MinIO storage and the NAS overlay |
| Public site | `bun run lint` (covers `site/`), `cd site && npm run build` |

## Maintenance rules

- Treat generated bindings as build output; change the Rust module first.
- Keep `README.md`, this file, `SECURITY.md`, and `DEPLOYMENT.md` synchronized
  whenever a service boundary or production component changes.
- Record actionable defects and their status in `Findings/BUG_ANALYSIS.md`; link to code
  and tests instead of duplicating architectural descriptions there.
- Date scanner snapshots. Live dependency status belongs in GitHub's
  Dependabot/Security views rather than an undated count in architecture docs.
