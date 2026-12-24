# LetsChat Deployment Index

Full tutorial (beginner step-by-step):

- Astro page: `/self-hosting` (source: `site/src/pages/self-hosting.astro`)
- Local preview URL: `http://localhost:4321/self-hosting`

Use this file as a compact operator reference.

The deployment invariants and known residual risks are summarized in
[`SECURITY.md`](SECURITY.md). The tracked code findings live in
[`Findings/BUG_ANALYSIS.md`](../Findings/BUG_ANALYSIS.md).

> **Backend service:** production runs **`core-api`** (.NET / ASP.NET Core
> Identity + PostgreSQL). The legacy Rust `auth-service` has been **removed**
> from the repo, and so has the containerised migration path that imported its
> SQLite `auth.db`. If you are still sitting on an un-migrated `auth.db`, see
> **Legacy `auth.db` import** below before bringing the stack up.

## Production Compose Entry Points

Shared core services:

- `docker-compose.prod.base.yml` — `spacetimedb` (with the one-shot
  `spacetimedb-config-init`), `chat-edge`, `postgres`, `core-api`, `module-init`,
  `archive-worker`, `livekit`, `minio`, `minio-init`, `web` (hosted browser SPA).

Topology overlays:

- Cloudflare Tunnel: `docker-compose.prod.tunnel.yml`
- Caddy reverse proxy: `docker-compose.prod.caddy.yml`

Optional, on top of either (or of the base file alone):

- `docker-compose.prod.nas.yml` — keeps uploaded files on a NAS; see
  [Files on a NAS](#files-on-a-nas).

The base file, your overlay and `.env` are the whole deployment: every
configuration file (Caddy, LiveKit, SpacetimeDB) is inline. `COMPOSE_FILE` in
`.env` names the files, so every command below is plain `docker compose …`.
Download them from a release, never from `main`: each release attaches the
copies that match its images.

Core API and LiveKit report Docker health status in `docker compose ps` using
HTTP probes (`/health` on port 8787 and `/` on port 44380, respectively).
Both check every 5 seconds, including during the 10-second startup grace period;
the first success marks the container healthy immediately and ends the grace
period early. Once the grace period ends, three consecutive failures mark it
unhealthy (probe runtime adds to the interval). Later successful probes restore
healthy status. `start_interval`
requires Docker Engine 25+. Use Compose 2.23.1+ for the inline chat-edge configuration.

These probes check API responsiveness and LiveKit node health, not dependency
health or end-to-end media delivery. Docker does not restart a container just
because it is unhealthy. Use a newly built/released Core API image with this
Compose configuration: the probe requires the included `curl` executable.

> **Already run a reverse proxy / `cloudflared` natively on the host?** Use
> **neither overlay** — set `COMPOSE_FILE=docker-compose.prod.base.yml` in
> `.env`, run `docker compose up -d`, and point your existing proxy/connector
> at the host loopback ports it publishes: core-api `127.0.0.1:8787`,
> SpacetimeDB `127.0.0.1:44300`, MinIO `127.0.0.1:44390`, LiveKit signalling
> `127.0.0.1:44380` (keep `chat`/`lk` as WebSocket upgrades). The bundled
> `cloudflared` resolves Docker service names and can't share a connector with
> a host-level one, which is why a host-managed proxy skips the overlay. In
> that setup `CLOUDFLARE_TUNNEL_TOKEN` is unused.

### Tunnel track

```bash
mkdir letschat && cd letschat
wget https://github.com/da-stoaz/letschat/releases/latest/download/docker-compose.prod.base.yml
wget https://github.com/da-stoaz/letschat/releases/latest/download/docker-compose.prod.tunnel.yml
wget -O .env https://github.com/da-stoaz/letschat/releases/latest/download/tunnel.env
# fill in .env, then:
docker compose pull && docker compose up -d
```

Both overlays route `spacetimedb:3000` through `chat-edge`. It allows only
`POST /v1/identity/websocket-token` and `GET /v1/database/letschat/subscribe`;
CORS preflights for the token exchange are answered locally. Allowed requests
go through core-api's authenticated WebSocket gateway before SpacetimeDB. Every other path
or method returns 404, including publish, SQL, identity creation and other
databases. No tunnel-route changes or additional WAF rules are needed.
Host proxies keep using `127.0.0.1:44300`; the administrative API is available
only on `127.0.0.1:44302` and the internal Docker network. Never proxy :44302.

### Caddy track

On both tracks, enter each public hostname once: `AUTH_DOMAIN`, `CHAT_DOMAIN`,
`LIVEKIT_DOMAIN`, `FILES_DOMAIN` and optionally `APP_DOMAIN`. Use hostnames only,
without a scheme or path. Compose builds all discovery and file URLs from
these values; Caddy uses the same hostnames directly. HTTPS is the default;
`PUBLIC_SCHEME=http` enables plain HTTP for LAN deployments. Both client SDKs
accept the generated HTTP(S) service URLs and open WS(S) connections as needed.
Leaving `APP_DOMAIN` empty omits the browser site and its advertised URL.

Remove the old `DISCOVERY_*`, `MINIO_PUBLIC_ENDPOINT` and
`VITE_WEB_CONNECT_URL` entries from the deployment `.env`. They are derived
container settings, not separate operator inputs. Existing Caddy deployments
can keep their hostname values; tunnel deployments copy the hostname from each
old public URL into the corresponding `*_DOMAIN` field.

Repository regression check: `python3 deploy/caddy/test_config.py` (Docker and
the `caddy:2` image required). It checks the real Caddy configuration, Compose
wiring and browser connect address without starting the application stack.

```bash
mkdir letschat && cd letschat
wget https://github.com/da-stoaz/letschat/releases/latest/download/docker-compose.prod.base.yml
wget https://github.com/da-stoaz/letschat/releases/latest/download/docker-compose.prod.caddy.yml
wget -O .env https://github.com/da-stoaz/letschat/releases/latest/download/caddy.env
# fill in .env, then:
docker compose pull && docker compose up -d
```

Validate config before start: `docker compose config --quiet`.

Smoke-testing the base production compose on one machine? Set
`PUBLIC_SCHEME=http`, `AUTH_DOMAIN=localhost:8787`, `CHAT_DOMAIN=localhost:44300`,
`LIVEKIT_DOMAIN=localhost:44380`, `FILES_DOMAIN=localhost:44390` and
`APP_DOMAIN=localhost:44310`. Also set `ASPNETCORE_ENVIRONMENT=Staging` in `.env`:
core-api otherwise refuses to hand clients loopback addresses. Staging keeps
every secret check. The dev stack (`docker-compose.dev.yml`) is its own Compose
project (`letschat-dev`), so both can run side by side.

## Hosted web client (`app.<domain>`)

The `web` service serves the React/Vite bundle as static files, so users can
reach LetsChat from a browser without installing the desktop app. Its image
(`ghcr.io/da-stoaz/letschat-web`) is built once per release by GitHub Actions
like every other service; nothing is compiled on the server. It is
**single-tenant**: Caddy serves `/config.js` directly from the container settings,
with the auth URL Compose derives from `AUTH_DOMAIN`. The page loads it before
the app, so a browser hitting
`app.<domain>` auto-discovers this instance via
`auth.<domain>/.well-known/letschat.json` and goes straight to login — no
setup screen. Desktop builds are unaffected (the var is unset there).

Compose supplies the same derived URLs to core-api and web. Native Caddy
configuration serves the browser connect address and builds its CSP, including
WS(S) sources for the two socket services. There are no startup scripts or
separate URL overrides. Templates run only on the fixed `/config.js` response;
SPA files and user content are never evaluated as templates.

Other env (see the `.env.production.*.example` files):

- `APP_DOMAIN=app.example.com` — Compose builds the URL advertised as `web` in
  `/.well-known/letschat.json`. Shareable invite links point at core-api's
  `https://<AUTH_DOMAIN>/invite/<token>` page either way: it renders the
  link-preview card (space name only, and only for invites open to anyone) and
  offers the desktop app, plus "Continue in browser" when `APP_DOMAIN` is set.
- `VITE_WEB_WS_COMPRESSION=gzip` — DB WebSocket compression in browsers
  (`gzip` default, or `none`). The client auto-downgrades to `none` if a gzip
  socket fails to establish, so this never strands a user.
- `MINIO_CORS_ALLOW_ORIGIN=*` — CORS for the presigned URLs. Do **not** narrow
  this to the web origin alone; it also gates desktop uploads (see
  [Troubleshooting: file and profile-picture uploads fail silently](#troubleshooting-file-and-profile-picture-uploads-fail-silently)).

Routing:

- **Caddy track**: `APP_DOMAIN` enables the site that proxies to `web:80`.
  Point its hostname in DNS at the host.
- **Tunnel track**: add an ingress rule `app.<domain> -> http://web:80` in the
  Cloudflare Zero Trust dashboard (WebSocket not required — static files only).

> After changing a hostname, run `docker compose up -d` so core-api, web
> and (on the Caddy track) Caddy receive the same new value. Changing only
> `VITE_WEB_WS_COMPRESSION` needs `docker compose up -d web`. Compose rejects
> missing required hostnames. Use only `gzip` or `none` for compression.

## Legacy `auth.db` import

Not applicable to fresh deployments, and not applicable to any deployment
already running core-api — which is all of them. The Rust `auth-service` is
gone, and with it the `core-api-migrator` compose service, the
`letschat-core-api-migrator` image, and the `auth_data` volume.

The importer itself is still in the repo as a plain CLI tool for the one case it
still serves: an `auth.db` file rescued from an old machine.

```bash
# Copy the file off the old host first, then, against the new stack's postgres:
dotnet run --project core-api/tools/CoreApi.Migrator -- \
    --sqlite ./legacy-auth.db \
    --postgres "Host=localhost;Port=5433;Database=auth;Username=letschat;Password=..."
# --dry-run previews without writing.
```

Idempotent: re-running skips users already present by username or SpacetimeDB
identity. Argon2id hashes are copied verbatim, so migrated users keep their
passwords. Imported accounts get an `<username>@migrated.local` placeholder
email — ask those users to set a real one after their first sign-in.

If you have an old `letschat_auth_data` Docker volume still lying around, it
holds nothing but that SQLite file. Snapshot it if you're feeling paranoid,
then `docker volume rm letschat_auth_data`.

## SpacetimeDB Publish (Production)

> **Version lockstep:** the operator's `spacetime` CLI, the `spacetimedb` npm SDK,
> the `spacetimedb` Rust crate, and the server image must all be on the **2.10.x**
> line. Upgrade the CLI with `spacetime version upgrade`. A minor-version skew
> breaks module load and the client connection.

`module-init` publishes automatically using its persisted owner identity. No
host CLI or second publish is needed. For administrative CLI commands, use the
same identity inside Compose, for example:

```bash
docker compose run --rm module-init \
  sql -s http://spacetimedb:3000 letschat "SELECT trusted_issuer FROM system_settings"
```

A separately installed CLI reaches the raw API at `http://127.0.0.1:44302`
and must authenticate as the module owner. Port :44300 is the client filter.

### Upgrades that break existing clients

`module-init` confirms routine migrations itself but **refuses** a schema change
that SpacetimeDB reports as breaking existing clients (for example a new column
in a table or view that apps decode). Older desktop apps would otherwise fail to
read data. The publish stops, `module-init` keeps retrying, and the previously
published module keeps serving, so chat stays up on the old schema:

```bash
docker logs letschat-module-init
# The above changes will BREAK existing clients. Do you want to proceed? [y/N]Aborting
```

Releases that ship such a change say so on the Breaking Changes page and start a
new client protocol, so older apps are told to update instead of failing. After
reading those notes, accept the change once for this upgrade:

```bash
docker compose run --rm module-init publish --server http://spacetimedb:3000 letschat \
  --bin-path /module/letschat_server.wasm --yes=remote,skip-login,migrate,break-clients
```

The next `module-init` retry then finds nothing left to publish and exits. Never
add `--delete-data`; data-deleting migrations go through the cold-archive rebuild.

## Upgrading a running deployment

From the deployment directory:

```bash
docker compose pull && docker compose up -d
```

`up -d` recreates only the containers whose image or configuration changed;
EF migrations and the module publish run on their own. With
`LETSCHAT_VERSION=latest` this moves to the newest release; a pinned
deployment raises `LETSCHAT_VERSION` in `.env` first.

When a release changes the Compose files, its Breaking Changes entry says so,
and core-api warns in its log and on the admin dashboard while the files on the
server don't match its image (`LETSCHAT_COMPOSE_REVISION`). Download that
release's copies before pulling (a pinned deployment uses
`releases/download/v<version>/` instead of `releases/latest/download/`):

```bash
wget -O docker-compose.prod.base.yml https://github.com/da-stoaz/letschat/releases/latest/download/docker-compose.prod.base.yml
wget -O docker-compose.prod.<track>.yml https://github.com/da-stoaz/letschat/releases/latest/download/docker-compose.prod.<track>.yml
docker compose pull && docker compose up -d
```

If you use `docker-compose.prod.nas.yml`, download that one the same way.

Releases before 1.9.0 also bind-mounted `livekit/config.prod.yaml`,
`spacetimedb/config.prod.toml` and `deploy/caddy/Caddyfile`. Those are inline
now: add the `COMPOSE_FILE` line from the `.env` template once, then delete the
three files. Customisations of them go in a `compose.override.yml` listed last
in `COMPOSE_FILE`, so a downloaded Compose file never overwrites them; after
editing one, run `docker compose up -d --force-recreate <service>`.

Before upgrading, save a private copy of `.env` and both Compose files, and
keep the currently deployed Docker images until the upgrade is verified; do
not prune them. To roll back, restore those files (including the old
`LETSCHAT_VERSION`) and run:

```bash
docker compose up -d --pull never
```

This uses the retained images. Changing only `LETSCHAT_VERSION` is insufficient:
an older image can need settings that only its own Compose file passes. Every
release publishes `:<version>` and `:sha-<commit>` image tags. The third-party
images (SpacetimeDB, LiveKit, the MinIO-compatible Silo server, Postgres) are
pinned in the Compose file itself, so downloading it is what moves them.

> **⚠️ Never delete the `module_init_home` volume.** `spacetime login` mints a
> **new** identity every time it runs, and only the identity that created a
> database may update it. That volume is what keeps `module-init`'s identity
> stable across upgrades. Lose it and every subsequent publish fails with:
>
> ```
> 403 Forbidden: <identity> is not authorized to perform action on
> database <db>: update database
> ```
>
> and `restart: on-failure` turns that into a crash loop. The identity cannot be
> recovered — a non-owner cannot `publish`, `rename`, or even `delete` the
> database. Recovery means publishing under a **new** database name, replacing
> the fixed `letschat` name in `docker-compose.prod.base.yml` (module-init's
> publish target, core-api's `SPACETIMEDB_MODULE_NAME` and `DISCOVERY_DATABASE`,
> the archive-worker's `SPACETIMEDB_MODULE_NAME`), and rebuilding the
> data from the cold archive (see *Cold archive*), which is one more reason to
> confirm the archive worker is actually replicating.
>
> Deployments created **before** v1.0.0 have no such volume, so their publisher
> identity was already ephemeral. Treat the first 1.0.0 upgrade of such a
> deployment as a fresh install (or plan the rename + archive-rebuild above).

## Automatic SpacetimeDB bootstrap

core-api mounts `module_init_home` read-only and reads the publisher token from
`.config/spacetime/cli.toml`. It pins its OIDC issuer automatically, retrying
every ten seconds until the module and credentials are ready. No token copying
or admin login is required. `SPACETIMEDB_SERVICE_TOKEN` remains an optional
explicit override. Missing credentials or failed setup are logged and retried.

The publisher token is needed only to pin the issuer the first time (or to pin
a changed `SPACETIME_OIDC_ISSUER`). Every other admin call core-api makes
(account access, admin role sync, space-create policy, archive-worker
registration, attachment cleanup) is signed with core-api's own control-plane
token: subject `letschat:control-plane`, which the module treats as an instance
admin once that issuer is pinned. It needs no chat account, so admin operations
no longer depend on an administrator having signed into the client.

### Audit log

The module logs every change to a space and every instance-admin action to
`docker compose logs spacetimedb` (or `spacetime logs`), one line each:
`audit space=<id> action=member.ban actor=<identity> target=<identity> detail="spam"`
and `admin action=set_user_admin actor=core-api target=<identity> is_admin=true`.
Space owners and moderators see the same changes for their space under
Space settings → Audit log, which keeps the newest 500 entries per space.
That in-app log is not part of the cold archive, so an archive rebuild starts
it empty; the container log keeps whatever your log retention keeps.

### Space roles

Spaces have custom roles (Space settings → Roles), and channels can be
restricted to chosen roles. On the first start after the upgrade, core-api
gives every existing space a built-in Moderator role, assigns it to the current
moderators, and restricts each moderator-only channel to it (`migrate_space_roles`;
the `admin action=migrate_space_roles` log line confirms it). Nothing changes
for members in between. Roles and channel access are archived and restored by
an archive rebuild like the rest of a space.

The publisher receives the reserved `@module-owner` admin row at module init.
Public registrations never receive admin just for arriving first. Until the
issuer is pinned, new chat registrations are rejected; existing accounts keep
working. The human bootstrap account is created only when no admin exists.
Once another admin exists, deleting the bootstrap account does not recreate it
on restart.

Keep `module_init_home`, `archive_worker_data` and `core_api_data` with your
backups. Existing explicit OIDC keys must remain configured during an upgrade.

## Cold archive (durability)

SpacetimeDB keeps its data in memory and has no second copy. A destructive
schema change halts `spacetime publish` on a "requires deleting data" prompt,
and the only way through is `--delete-data` — which wipes message history.

The **archive-worker** closes that hole. It subscribes to the gated `archive_*`
views and mirrors every durable row into an `archive` PostgreSQL database in
real time. With that copy in place a destructive migration becomes survivable:
drain → `--delete-data` → rebuild from Postgres.

It runs by default in the production compose. `core-api` owns the schema and
creates the `archive` database on startup; the worker only writes to it.

### Automatic identity registration

core-api reads the worker token from a read-only mount of `archive_worker_data`
and registers its identity automatically, including replacements while core-api
is running. The worker waits for registration before subscribing to archive views.
Before connecting, it validates its persisted token and replaces it automatically
if SpacetimeDB rejects it with HTTP 401. Network/server failures do not rotate the
identity; explicitly configured tokens remain under operator control.
Check both setup and actual replication:

```bash
docker compose logs core-api
# Pinned SpacetimeDB trusted issuer to http://core-api:8787.
# Registered archive-worker identity ...
docker compose exec postgres \
  psql -U letschat -d archive -c 'SELECT count(*) FROM archive_user;'
```

The fresh module's owner row should already be replicated. After sending a test
message, verify it in `archive_message` as well. Replacing the worker token volume
does not require a core-api restart. An unregistered worker waits. During a restore,
replication copies messages but does not delete archive rows. After the ten-minute
restore quiet period, core-api rebuilds the references on its next cleanup sweep;
the running worker then automatically reconciles the archive. Token recovery
neither resets databases nor releases restore fences.

Failed archive writes are retried in order with a backoff capped at 15 seconds.
Later writes and reconciliation watermarks wait for that operation to succeed.
Persistent schema or database errors therefore pause replication and require
operator attention; they are logged rather than silently skipping rows.

### Rebuilding SpacetimeDB from the archive

After a destructive migration, restore the durable tables from Postgres by
running the worker once in rebuild mode:

```bash
docker compose run --rm \
  -e ARCHIVE_REBUILD=1 archive-worker
```

It reloads the archived tables with their original primary keys and timestamps.
Each batch waits for the database's commit confirmation before sending the next.
Success is logged only after every batch is confirmed; reducer failures,
confirmation timeouts, connection failures and cancellation exit with code 1.
A failed restore can have committed earlier batches: correct the cause and rerun
the idempotent restore before resuming normal operation. Take a Postgres backup
first — this is the copy you are restoring
from, and it is the only one.

Attachment cleanup is paused from the moment `--delete-data` runs: the module's
`init` fences the storage collector so it cannot mistake the empty tables for
unreferenced files. The first restore batch turns that into a normal 10-minute
quiet period, after which cleanup resumes on its own. If you wiped the database
deliberately and are **not** restoring, lift the fence as an instance admin once
you have accepted that old attachments become collectable:

```bash
spacetime call letschat release_storage_init_fence '{"none":[]}'
```

A brand-new instance needs nothing: core-api lifts the fence itself, because none
of its stored files predates the database. After a wipe under existing files the
module refuses that automatic release until the restore runs.

Rebuild reducers raise the module-managed `IdCounter` values past every restored
auto-increment id, so new rows cannot collide with restored rows. Instances
rebuilt before those counters existed can repair them idempotently with
`archive_reseed_id_counters`. Still verify a test message and DM after a rebuild
before ending maintenance mode.

### Disabling it

Unset `ARCHIVE_DATABASE_URL` on `core-api` and remove the `archive-worker`
service. You then have no second copy of message history.

## SpacetimeDB identity — the issuer is permanent

core-api is the OIDC issuer for SpacetimeDB: it signs each user's SpacetimeDB
access token, and SpacetimeDB verifies that signature by fetching
`{SPACETIME_OIDC_ISSUER}/.well-known/openid-configuration` and the JWKS behind
it. Two consequences worth understanding before you operate this:

1. **That fetch is made by the SpacetimeDB container**, not by any client. The
   issuer is therefore pinned in compose to the internal service address
   `http://core-api:8787`, which is reachable on the Docker network in both
   topologies. A public `https://auth.<domain>` URL is deliberately *not* used:
   the container would have to leave the host and come back (unreliable behind
   NAT, and not routable at all on the tunnel setup).

2. **The issuer string is hashed into every account's identity**
   (`blake3(issuer + "|" + account id)`). This is what makes identities
   deterministic and survive a SpacetimeDB data wipe — but it also means
   changing the issuer re-derives every identity and orphans every account from
   its spaces and messages. **Never edit `SPACETIME_OIDC_ISSUER` after the first
   user registers.** It is set in compose rather than `.env` for that reason.

Fresh installations generate the signing key once in `core_api_data`.
`SPACETIME_OIDC_PRIVATE_KEY` optionally supplies an existing key (base64-encoded
PEM); keep that override when upgrading an existing installation. Rotating it invalidates access
tokens already issued — everyone signs in again — but leaves accounts,
identities and data untouched.

**If you rotate it, restart the `spacetimedb` container too.** SpacetimeDB
caches the issuer's JWKS and does not re-fetch when it meets an unknown key id,
so until it restarts every token signed by the new key is rejected with
`401 Specified key ID not found in JWKs`. Client-visible symptom: voice fails
with "You are not a participant in this voice room", because the room
authorization query fails closed.

Upgrading an instance that predates this: core-api migrates identities
automatically on first start, re-keying SpacetimeDB's rows and its own records
in one pass. No manual steps, no wipe. If SpacetimeDB is unreachable at that
moment the migration is deferred and retried on the next start.

## Who may create a chat account

The public gateway admits only active core-api accounts. The module also
protects registration independently with two checks:

- Every client-callable reducer requires the caller to have a `User` row, i.e. a
  registered account on this instance.
- `register_user`, the only reducer that creates one, requires the caller's
  token to carry the `iss` claim of this instance's OIDC issuer — which only
  core-api can sign for. That is what makes `REGISTRATION_OPEN`,
  `REQUIRE_EMAIL_CONFIRMATION` and `REQUIRE_ADMIN_APPROVAL` binding on the chat
  side and not just on the HTTP API.

core-api sets `SPACETIME_OIDC_ISSUER` through the owner-authenticated
`set_trusted_issuer` reducer. Its background bootstrap retries until this
succeeds. Before then, registration fails closed. Existing registered users
are unaffected by a temporarily absent pin.

Confirm setup through `docker compose logs core-api`: it logs
`Pinned SpacetimeDB trusted issuer to …` on success. Persistent bootstrap
warnings indicate a missing owner credential or an unreachable module.

## Ending a session: disables and password resets

The public chat path is `chat-edge → core-api → SpacetimeDB`. The gateway checks
PostgreSQL account status, token generation and expiry before admitting a socket,
including when a ticket was exchanged before a password or status change.

- Credential and account-status changes close revoked sockets on that core-api
  process immediately. This stops subscriptions, procedures and reducers together.
- Each socket also rechecks PostgreSQL every five seconds, with a three-second
  query timeout. External changes, expired tokens and unavailable account
  validation close the connection. Changing a password requires signing in
  again; the client does this with the new password.
- Password and generation changes are saved together. Module access-state pushes
  are retried automatically from PostgreSQL in batches of up to 100 accounts
  every ten seconds (plus batch duration), including after restarts. Revocation
  at the public gateway remains effective during module outages.

**Upgrade core-api, the module and the base Compose configuration together.**
Recreate `chat-edge` so existing sockets on the old direct route are closed.
Keep the raw API on `127.0.0.1:44302` private; exposing it bypasses the gateway.
No public hostname or client protocol change is needed. Tickets are held in
memory: the supported single-core-api deployment needs no shared session store;
multiple replicas would require sticky routing for ticket exchange and upgrade.

To confirm the module's view of an account:

```
spacetime sql -s <server> <database> \
  "SELECT username, suspended, min_token_generation FROM user WHERE username = '<name>'"
```

## Admin Control Panel

`core-api` serves the admin Razor area on container port `8788`. The
host mapping is **loopback-only** (`127.0.0.1:48788`), so the panel is not
reachable from the public internet even with the reverse proxy running.

Reach it from an operator workstation via SSH port-forward:

```bash
ssh -L 8788:127.0.0.1:48788 your-host
# then open http://localhost:8788/admin in a browser
```

The first time the stack starts, the bootstrap admin from
`ADMIN_BOOTSTRAP_USERNAME` / `ADMIN_BOOTSTRAP_PASSWORD` / `ADMIN_BOOTSTRAP_EMAIL`
is created automatically. Change the password as soon as you sign in and
unset those env vars on the next deploy.

The separate SpacetimeDB module owner is seeded during publish and is the only
initial chat-domain admin. Normal registrations are never promoted implicitly;
core-api forwards the configured human administrator's explicit role with its
control-plane token.

## Service / Env Reference

| Area | Key env / file | Notes |
|---|---|---|
| Auth backend | `AUTH_JWT_SECRET` | Required. Signs the client session tokens (HS256) |
| SpacetimeDB HTTP | `SPACETIMEDB_HTTP_URL` | Where core-api reaches the module for reducer and `/sql` calls. Wired in compose to `http://spacetimedb:3000`; the code default (`localhost:4300`) is for host-run dev only and is wrong inside a container. See "Voice fails" below. The module name is fixed to `letschat` in compose for every service |
| Secrets, generally | every `change-me…` value | core-api refuses to start while any secret (`AUTH_JWT_SECRET`, `LIVEKIT_API_SECRET`, `MINIO_ACCESS_KEY`/`MINIO_SECRET_KEY`, `POSTGRES_PASSWORD`, `ADMIN_BOOTSTRAP_PASSWORD`, `SPACETIME_OIDC_PRIVATE_KEY`) still holds the example file's placeholder — those values are public |
| Environment | `ASPNETCORE_ENVIRONMENT` | Leave unset (`Production`). `Staging` only for a local smoke test on loopback URLs: it skips the client-reachability check, not the secret checks. Never `Development` |
| SpacetimeDB identity | `SPACETIME_OIDC_PRIVATE_KEY` | **Optional override.** Fresh installs generate and persist the RS256 key in `core_api_data`; existing installs keep their explicit key. Replacing it forces every user to sign in again. `SPACETIME_OIDC_ISSUER` is fixed in compose and must never change (see below) |
| PostgreSQL | `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB` | Only the password is mandatory; defaults are `letschat` / `auth` |
| Cold archive | `ARCHIVE_DB` | Database name for the durable mirror, default `archive` (same Postgres instance as auth). Wired in compose for both `core-api` and `archive-worker`; identity registration is automatic — see "Cold archive" above |
| Bootstrap admin | `ADMIN_BOOTSTRAP_USERNAME`, `ADMIN_BOOTSTRAP_PASSWORD`, `ADMIN_BOOTSTRAP_EMAIL` | First-run seeding; remove from env after first sign-in |
| Registration policy | `REQUIRE_EMAIL_CONFIRMATION`, `REQUIRE_ADMIN_APPROVAL` | Booleans (`true`/`false`) — also runtime-editable via the admin panel |
| Email | `EMAIL_SENDER`, `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD`, `SMTP_USE_STARTTLS`, `EMAIL_FROM_ADDRESS`, `EMAIL_FROM_NAME` | `EMAIL_SENDER=smtp` for real delivery; `log` only in dev |
| Rate limiting | `RATE_LIMIT_PERMIT`, `RATE_LIMIT_WINDOW_SECONDS` | Per-IP fixed window, separate budgets for registration, email, and password actions; sign-in allows 10× |
| Client versions | `RECOMMENDED_CLIENT_VERSION`, `MIN_CLIENT_VERSION` | Optional; recommended defaults to the backend version, minimum to the protocol family's first client (1.6.2 for protocol 1) |
| LiveKit | `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET` | Compose passes the pair to LiveKit as `LIVEKIT_KEYS` and to core-api, so they cannot disagree. The server config itself is `LIVEKIT_CONFIG` in `docker-compose.prod.base.yml` |
| MinIO | `MINIO_ACCESS_KEY`, `MINIO_SECRET_KEY`, `FILES_DOMAIN` | Served by the pinned MinIO-compatible Silo image. Compose derives `MINIO_PUBLIC_ENDPOINT` from `FILES_DOMAIN` and `PUBLIC_SCHEME`; presigned URLs use this public address. Existing `minio_data` volumes are reused |
| MinIO CORS | `MINIO_CORS_ALLOW_ORIGIN` | Keep `*`. Gates the presigned **upload** PUT as well as downloads, and the desktop app's origin is `tauri://localhost` / `http://tauri.localhost` — pinning to `https://app.<domain>` alone silently blocks every desktop upload at the CORS preflight |
| Discovery JSON | Derived automatically | Core-api serves `/.well-known/letschat.json`. Compose builds the `DISCOVERY_*` container settings from the hostnames below; no second set of URLs in `.env`. `database` is fixed to `letschat` |
| Tunnel only | `CLOUDFLARE_TUNNEL_TOKEN` | Required by `cloudflared` service |
| Public addresses (both tracks) | `AUTH_DOMAIN`, `CHAT_DOMAIN`, `FILES_DOMAIN`, `LIVEKIT_DOMAIN`, `APP_DOMAIN` | Hostnames only; enter each once. Compose derives URLs and Caddy serves routing, CSP and `/config.js` natively. Empty `APP_DOMAIN` omits the public browser site. Optional `PUBLIC_SCHEME=http` for LAN; default `https` |

## Upload limits and multipart transfers

Files up to the configured part size are uploaded in one presigned PUT straight
to MinIO. Larger files use S3 multipart: each numbered PUT carries one part,
and core-api checks all sizes before asking MinIO to assemble the object.
Interrupted uploads can retry completed parts within the live two-hour session;
cross-restart resume and download resume are not implemented. Core API enforces:

| Limit | Value | Where |
|-------|-------|-------|
| Per file | 500 MiB initially | `UPLOAD_MAX_FILE_SIZE_MIB`, then `/admin/config` |
| Multipart part | 64 MiB initially | `UPLOAD_PART_SIZE_MIB`, then `/admin/config` (5–90 MiB) |
| Avatar / space icon | 10 MiB and `image/*` | enforced by core-api and mirrored in the client pickers |
| Per-user upload rate | 2 GiB per UTC day initially | `DAILY_UPLOAD_QUOTA_MIB`, then `/admin/config`; charged bytes plus today's pending reservations |
| Stored bytes per user | unlimited initially (`0`) | `USER_STORAGE_LIMIT_MIB`, then `/admin/config`; confirmed objects plus all pending reservations |
| Stored bytes per space | unlimited (`0`) | `/admin/config` only; channel attachments posted by every member of the space, confirmed plus pending. DMs, groups, avatars and icons don't count. Owners see usage under Space settings |
| Stored bytes per installation | unlimited initially (`0`) | `INSTANCE_STORAGE_LIMIT_MIB`, then `/admin/config`; all confirmed objects plus all pending reservations in this bucket |

Files stored before 1.14 are charged to their space on core-api's first start
(`Charged N existing channel file(s) to their space` in the log), through each
uploader's own channel list; files from channels the uploader can no longer see
stay uncharged.

The five upload/quota `.env` values seed the PostgreSQL `SystemConfig` fields
once. Later changes in `/admin/config` take effect for new requests immediately;
editing `.env` again does not overwrite them. Existing sessions retain their
original reservation and part size. The API publishes the effective limits in
discovery; authenticated users can read current personal usage at
`POST /uploads/quota`, and see and delete their largest files in
Settings → Storage (`/uploads/mine`, `/uploads/delete`). The admin page shows tracked installation usage. Stored
quota changes never delete existing files; a lower limit blocks new requests
until enough tracked objects are removed. Registry rows remain charged until
MinIO deletion succeeds. At startup, quota-limited upload requests wait for a
complete bucket inventory; a failed inventory returns a retryable error, not an
undercounted allowance. Raising the file maximum above 500 MiB is possible
(up to the separate 2 GiB per-file cap),
but browser downloads still buffer the whole file in RAM until download
streaming/resume is implemented.

An unlimited installation quota does **not** guarantee free disk on the MinIO
volume: MinIO metadata, incomplete multipart uploads, other buckets, and other
services also use space. If MinIO reports `XMinioStorageFull` / HTTP 507, the
client shows an explicit storage-full error and never confirms the file. Failed
single-PUT reservations are aborted best-effort; tracked failures are retried
by the sweeper. Multipart sessions remain retryable until cancelled or expired.

What the proxy adds on top:

- **Caddy track** — the Caddyfile in `docker-compose.prod.caddy.yml` sets no `request_body max_size`;
  the configured app limit applies.
- **Tunnel track** — Cloudflare caps each request body at **100 MB on Free and
  Pro**. The default 64 MiB multipart parts stay below that cap, so a larger
  file can pass as several requests. A part size above 90 MiB is rejected by
  core-api configuration validation. **Downloads are not affected** by the
  request-body cap. Old clients without multipart support keep using one PUT;
  behind a tunnel those requests still fail above Cloudflare's body cap.

Confirmed objects are retained in PostgreSQL and referenced atomically by the
SpacetimeDB rows that use them. The lifecycle collector waits one hour, rebuilds
the reference table after upgrades/restores, and adopts pre-existing `uploads/`
objects from MinIO. An admin-only reducer then atomically creates permanent
deletion claims only for keys that have no reference; every reference-writing
reducer rejects claimed keys. Core API deletes only claims returned by the
protected view together with its authorization/readiness sentinel. If
SpacetimeDB, MinIO, or the admin credential is unavailable, cleanup stops and
retains the registry row for retry. Cleanup runs with core-api's control-plane
token once the issuer is pinned, and an outage cannot make the collector guess
and delete live data.

Video posters are rendered by core-api in the background (`VideoThumbnailWorker`):
one job at a time, below-normal priority, a 30-second budget per job, three
attempts, new jobs before retries. ffmpeg reads the video through range
requests (index plus a few frames, never the whole file) and stores
`{videoKey}.thumb.jpg` next to it, which inherits the video's read rule and is
deleted with it.

Videos are also converted for streaming (`VideoPlaybackWorker`): HLS renditions
up to 720p and 1080p (H.264/AAC, never upscaled), stored in MinIO under
`derived/hls/`. Plan for the cost on the host:

- One encoder per installation (a PostgreSQL advisory lock), using two threads
  at below-normal priority, 30 minutes per job, inputs up to two hours.
- Up to 2 GiB of temporary disk inside the core-api container per job, and up
  to 2 GiB of output per video.
- Renditions count toward the uploader's and the installation's stored-byte
  limits; a video that does not fit is not converted.
- The original stays downloadable and playable while processing and if
  conversion fails after three attempts.

Both workers run ffmpeg sandboxed (see `SECURITY.md`). The core-api image ships
`ffmpeg` and `ffprobe`; outside the image set `FFMPEG_PATH` / `FFPROBE_PATH` or
install them on `PATH`, then restart. Without them the workers log a warning,
videos show a play placeholder and play the original, and jobs stay pending
until the tools are available.

Stop Core API during any destructive SpacetimeDB reset. Restore the chat-domain
data and run the reference rebuild before starting it again; this prevents an
in-flight deletion claim from outliving the SpacetimeDB tombstone table.

## Files on a NAS

`docker-compose.prod.nas.yml` moves MinIO's files (attachments and derived video
files) to an NFS share. PostgreSQL and SpacetimeDB stay on the server; don't put
those on a network share.

1. On the NAS, create an empty folder, share it over NFS and give the server's
   IP, and only that, read and write access: NFS has no password and no
   encryption. "Squash all users" is fine.
   `showmount -e <NAS IP>` (package `nfs-common`) prints the path for `NAS_PATH`.
2. Next to your other Compose files, download the overlay from the release you run:

   ```bash
   wget https://github.com/da-stoaz/letschat/releases/latest/download/docker-compose.prod.nas.yml
   ```

3. In `.env`, add it to the end of `COMPOSE_FILE` and set the share:

   ```bash
   COMPOSE_FILE=docker-compose.prod.base.yml:docker-compose.prod.<track>.yml:docker-compose.prod.nas.yml
   NAS_HOST=192.168.1.50
   NAS_PATH=/var/nfs/shared/letschat
   ```

4. Run `docker compose up -d`.

On that first start Compose stops MinIO and `files-to-nas` copies the existing
files, then MinIO starts on the NAS. Attachments are unavailable during the copy;
chat and calls keep working. If the copy fails, MinIO stays stopped and
`docker compose logs files-to-nas` says why. Fix it and run `docker compose up -d`
again, or remove the overlay from `COMPOSE_FILE` to return to the local files.
Later starts skip the copy: the marker `.letschat-files` in the NAS folder
records that it is done.

The admin dashboard then shows "Files are stored on: NAS (address)". It names the
configured NAS and doesn't check its health. The address is a tag on the MinIO
bucket, which `minio-init` sets on every `docker compose up -d`.

**Freeing the local disk.** The originals stay in the `minio_data` volume. Once
old and new attachments open, delete them (the prefix is your project name,
usually the folder's):

```bash
docker volume ls -q | grep minio_data
docker compose down
docker volume rm letschat_minio_data
docker compose up -d
```

**When the NAS is away.** Uploads and downloads wait and continue when it
returns. The share is mounted by Docker, so MinIO never writes to the local disk
instead. If the server boots before the NAS, MinIO can't start and Docker does
not retry it; run `docker compose up -d` once the NAS is up. To automate that,
add this to `crontab -e`, with your folder:
`@reboot sleep 300 && cd ~/letschat && docker compose up -d`.

**Changing `NAS_HOST` or `NAS_PATH`.** To move to another folder or NAS, stop the
stack and copy everything first, including the hidden `.minio.sys` and
`.letschat-files`; without the marker, the old local files would be copied there
instead. Compose then asks to recreate the volume and warns that data will be
lost. Answer `y`: only Docker's pointer to the share is replaced, the files on
the NAS stay.

**Going back.** Removing the overlay returns to the local volume, which lacks
everything uploaded since the move. Copy the NAS folder back into it first if you
need those files. The dashboard then still names the NAS, because its tag was
copied too; remove it once MinIO runs on the local volume:

```bash
docker compose exec minio sh -c 'mc alias set s http://localhost:44390 "$MINIO_ROOT_USER" "$MINIO_ROOT_PASSWORD" && mc tag remove s/letschat-files'
```

**NFS version.** NFS 3 is the default because practically every NAS offers it.
For a NAS with NFS 4 only, set `NAS_NFS_OPTIONS=nfsvers=4.1,hard,noatime`;
`NAS_PATH` may then be shorter, since NFS 4 paths start at the server's root export.

MinIO's community docs [don't guarantee consistency on
NFS](https://min.io/docs/minio/linux/operations/install-deploy-manage/deploy-minio-single-node-single-drive.html).
One MinIO on a share nobody else writes to avoids the usual cause, several
machines changing the same files. Keep that folder for LetsChat only and back it
up; RAID is not a backup.

## Troubleshooting: file and profile-picture uploads fail silently

**Symptom:** in production a profile picture or chat attachment never uploads.
The picker opens, the spinner runs, and either nothing changes or you get a bare
"network error" — while the same build works fine against local dev services.

**Cause:** `MINIO_CORS_ALLOW_ORIGIN` pinned to the hosted web origin only
(`https://app.<domain>`). Uploads are a browser-issued `PUT` straight to
`files.<domain>` with a presigned URL, and `Content-Type: image/png` is not a
CORS-safelisted value — so every upload is preceded by a preflight `OPTIONS`.
MinIO answers that preflight with `Access-Control-Allow-Origin` only for the
origins on this list, and **the desktop app is not on it**: the Tauri webview
enforces CORS like any browser and its page origin is `tauri://localhost`
(macOS/Linux) or `http://tauri.localhost` (Windows). Dev never shows this
because the dev MinIO runs with MinIO's default of `*`.

**Fix:** set `MINIO_CORS_ALLOW_ORIGIN=*` and `docker compose up -d minio`.
The presigned URL's SigV4 signature — not the `Origin` header — is what
authorises the request, so `*` gives up no access control. If you must pin it,
list every client origin:

```
MINIO_CORS_ALLOW_ORIGIN=https://app.example.com,tauri://localhost,http://tauri.localhost
```

**Confirm:** the preflight should echo your origin back.

```bash
curl -i -X OPTIONS https://files.example.com/letschat-files/probe   -H "Origin: tauri://localhost"   -H "Access-Control-Request-Method: PUT"   -H "Access-Control-Request-Headers: content-type"
# expect: 200 + access-control-allow-origin. No such header = uploads are blocked.
```

## Troubleshooting: voice fails with "You are not a participant"

`/livekit/token` authorizes a room by reading the caller's voice-presence row
out of the module over `/sql`. If core-api cannot reach SpacetimeDB, that read
cannot happen — and before v1.0.5 the failure was reported to the user as a
permission denial, which is the wrong place to go looking.

Since v1.0.5 the two are distinguished:

- **`403` "You are not a participant in this voice room."** — the module
  answered and you hold no presence row. A real authorization decision.
- **`503` "Voice is temporarily unavailable…"** — the module never answered.
  An outage or a misconfiguration, and worth retrying.

For the `503`, check core-api's log for the line naming the address it tried:

```bash
docker compose logs core-api | grep -i "CANNOT REACH\|Voice presence"
```

core-api probes SpacetimeDB once at startup and logs at `Error` if it is
unreachable, naming the configured URL. The usual cause is
`SPACETIMEDB_HTTP_URL` missing or pointing at `localhost` — inside a container
that resolves to core-api itself, not to the database. Compose sets it to
`http://spacetimedb:3000`; a deployment whose compose file predates v1.0.5 does
not set it at all, and should be updated (or the variable added by hand).

Same root cause, other symptoms: `trusted_issuer` stays empty, instance-admin
changes never reach the module, and the OIDC identity migration defers forever.

## Discovery Contract (`/.well-known/letschat.json`)

LetsChat setup auto-discovery expects this shape:

```json
{
  "spacetimedb": "https://chat.example.com",
  "auth": "https://auth.example.com",
  "livekit": "https://lk.example.com",
  "database": "letschat",
  "serverVersion": "1.7.0",
  "recommendedClient": "1.7.0",
  "minClient": "1.6.2",
  "clientProtocol": 1,
  "uploadPartSizeBytes": 67108864,
  "uploadMaxFileSizeBytes": 524288000,
  "dailyUploadQuotaBytes": 2147483648,
  "userStorageLimitBytes": 0,
  "instanceStorageLimitBytes": 0,
  "web": "https://app.example.com",
  "invite": "https://auth.example.com/invite"
}
```

Compose derives the three service URLs as HTTP(S); the SDKs open WS(S)
connections from them. The upload fields are the effective limits from
`/admin/config` (`0` means unlimited). `web` is `null` without `APP_DOMAIN`.
`invite` is the base of shareable invite links.

`serverVersion` is the running core-api version. `recommendedClient` defaults
to that release; `minClient` defaults to the first client in the protocol family
(1.6.2 for protocol 1). Operators can override both version settings via env.
The client checks `clientProtocol` and `minClient` before connecting. The
recommendation selects the instance's manual downloads and the version that
desktop apps offer to update to (see "Desktop and web client compatibility").

LiveKit scheme by track:

- Tunnel track: `wss://lk.<domain>` — LiveKit's WebSocket **signalling** is
  tunnelled through Cloudflare (TLS terminated at the edge). The SRTP **media**
  ports (44381/44382) are not tunnelled and stay force-forwarded to the host;
  clients reach them directly via the host's public IP in the ICE candidates,
  so media does not depend on the `lk.<domain>` DNS record.
- Caddy track: `wss://lk.<domain>` — Caddy terminates TLS and proxies signalling
  to `livekit:44380`; media ports forwarded the same way.

> **Why both tracks are `wss://`.** WebRTC media is always DTLS-SRTP encrypted,
> so a passive sniffer can't reconstruct a call. But the signalling channel
> carries the SDP, ICE candidates, DTLS fingerprints, and the LiveKit join
> token in cleartext over plain `ws://` — enough for an active MITM to swap
> fingerprints and relay the media, or to replay the token. Putting signalling
> behind TLS (`wss://`) on both tracks closes that gap.

> **Media reachability (both tracks).** The media ports — `44382/udp`
> (primary) and `44381/tcp` (fallback for UDP-blocked clients) — must be
> **port-forwarded on the router to the host's LAN IP**; this is a manual step
> the tunnel does not perform.
> `use_external_ip: true` STUN-detects the public IP at container start only.
> A dynamic public IP is still fine: LiveKit's healthcheck looks the IP up once
> a minute and restarts LiveKit when it changed, so calls recover within about a
> minute of an ISP reconnect (`docker logs letschat-livekit | grep "public IP
> changed"`). Signalling is unaffected (Caddy/tunnel-fronted). **CGNAT** (where `curl -4 ifconfig.me`
> ≠ the router's WAN IP) makes direct media impossible — those deployments need
> a TURN relay on a public-IP VPS (or Cloudflare Realtime).

Public routing:

- Tunnel track: add `auth.<domain> -> http://core-api:8787` (also serves
  `/.well-known/letschat.json`) and `lk.<domain> -> http://livekit:44380`
  (WebSocket enabled) ingress rules in Cloudflare Tunnel.
- Caddy track: `auth.<domain>` serves discovery automatically; ensure its DNS
  points to the host IP.

## Configuration lifecycle (env vs admin panel)

Two layers of config, two lifecycles:

- **Env-only** — secrets and infrastructure pointers (`AUTH_JWT_SECRET`,
  `POSTGRES_PASSWORD`, `MINIO_*`, `LIVEKIT_*`, `DISCOVERY_*`, `ADMIN_BOOTSTRAP_*`,
  `EMAIL_SENDER`, `RECOMMENDED_CLIENT_VERSION`, `MIN_CLIENT_VERSION`). Read
  once at startup. Restart-only to change.
- **First-run defaults** — operational policy (`REQUIRE_EMAIL_CONFIRMATION`,
  `REQUIRE_ADMIN_APPROVAL`, `SMTP_*`, `EMAIL_FROM_*`, `RATE_LIMIT_*`). On a
  fresh deployment these seed a row in the runtime `SystemConfig` table; from
  then on the live value comes from `/admin/config` and **the env vars are
  ignored**. The env file becomes documentation, not configuration.

Implications:

- Bootstrap: a fresh deploy can be fully configured from `.env` before the
  admin panel is ever opened.
- Live edits: post-bootstrap, change policy/SMTP/rate-limit via the admin
  panel — no restart.
- "I changed `SMTP_HOST` in `.env` and nothing happened" → expected. Edit it
  in `/admin/config`, or wipe the Postgres volume to re-seed from env.
- Rolling out a new instance from the same `.env`: env defaults apply
  cleanly because there's no row yet to override them.

## Upgrade Strategy

Routine releases do **not** have to be applied one-by-one. EF Core applies
all pending migrations on `core-api` startup in order, the SpacetimeDB module
diff is computed against whatever is currently published, and the Tauri
desktop binary is independent of both. Going from `vA` directly to `vC` runs
the same end state as `vA → vB → vC`.

Two exceptions where the order DOES matter:

1. **SpacetimeDB schema changes that break clients or delete data.**
   `module-init` never deletes data and refuses changes that break existing
   clients; see "Upgrades that break existing clients" above. Skipping
   versions can combine several releases' changes into one such publish.
2. **Env var renames.** Always read the release notes for new/renamed
   variables before pulling. core-api fails fast on missing required values,
   but a renamed-but-still-set old name silently falls back to defaults.

## Operations Basics

Update cycle (both tracks): `docker compose pull && docker compose up -d`.
Image pulls do not update the Compose files; a release that changes them says
so (see "Upgrading a running deployment"). Recreating LiveKit interrupts active
calls. Release-specific steps are on the site's Breaking Changes page.

Minimum backups, taken together (a partial restore can break identities or
attachment links):

- `postgres_data` — accounts, system config, audit log, upload registry, and
  the `archive` database with the chat copy
- `spacetimedb_home` — live chat data
- `minio_data` — attachments and derived video files (with
  [Files on a NAS](#files-on-a-nas): the NAS folder instead)
- `core_api_data` — the generated OIDC signing key and service identities
- `module_init_home` — the module owner identity (see the warning above)
- `archive_worker_data` — the archive worker's identity

PostgreSQL backup example (both databases):

```bash
docker exec letschat-postgres pg_dump -U letschat auth | gzip > auth-$(date +%F).sql.gz
docker exec letschat-postgres pg_dump -U letschat archive | gzip > archive-$(date +%F).sql.gz
```

## Instance landing page and installers

core-api serves a public page at `https://<AUTH_DOMAIN>/` that detects the
visitor's platform, links installers through `/downloads/{os}`, and opens the
desktop app with this instance preconfigured. `/downloads/{os}` streams a
matching file from `/app/wwwroot/downloads/` in the core-api container when
one exists (`macos-universal.dmg`, `macos-arm64.dmg`, `windows-x64.msi`,
`windows-x64.exe`, `linux-x64.AppImage`, `linux-x64.deb`); otherwise it
redirects to that platform's asset in the GitHub release named by
`recommendedClient`. Mount a read-only folder there to serve installers from
your own bandwidth.

## Desktop and web client compatibility

Discovery now declares a compiled-in `clientProtocol` independently of the app
version. Protocol 1 starts with client 1.6.2; its default `minClient` remains
1.6.2 across compatible backend releases. `MIN_CLIENT_VERSION` overrides that
floor; `RECOMMENDED_CLIENT_VERSION` selects the version offered by the instance's
download page and does not by itself reject other compatible clients. Desktop
apps (1.6.5 and later) also update to it: an app offers the highest version
recommended by any of its saved servers, never a newer release, so desktop apps
move forward when you upgrade the backend. Set it to a newer published release to
hand out a client fix without upgrading the backend. Keep the
web image, Core API, and SpacetimeDB module on a tested deployment combination.

Clients check discovery before authentication and realtime connections. Older
backends without protocol metadata require an explicit compatibility warning
acknowledgment; network failures offer retry. Desktop updates are offered, not
forced: the app installs a signed release only after the user chooses to
restart, so a running call is never cut off. Apps older than 1.6.5 have no
updater and need one manual update. See [compatibility tests and release policy](../tests/compatibility/README.md).
