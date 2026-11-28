# Client/backend compatibility

Protocol 1 begins at **1.6.2**. The protocol covers required HTTP APIs, SpacetimeDB
views/reducers and generated bindings, plus connection behavior. It is independent
of release numbers. UI-only changes do not change the protocol. Additive changes
must work in both directions before retaining the same family; requiring a new
field/reducer/transport without a fallback requires a new family. This phase
supports protocol 1 only.

History pagination adds `load_older_*_messages_page` alongside the original
timestamp-only procedures. New clients fall back to the original calls only on
`No such procedure`; network and authorization errors remain retryable failures.
Older modules retain their equal-timestamp paging limitation until upgraded.

Backfilled edit/deletion synchronization adds `refresh_channel_messages` and
`refresh_direct_messages`. A client probes only after history has been loaded;
`No such procedure` stops refresh attempts for that connection while preserving
existing paging. Updated modules support bounded refresh without changing the
original procedures or required subscription list. Both client and module must
be updated for synchronization outside the recent-message window.

Group DMs add the `my_group*` views. Clients subscribe to them in a separate,
optional subscription after the required list; an older module rejects only that
subscription (`no such table`), and the client hides the Groups UI. The required
subscription list in `connection.ts` (the first `.subscribe([...])`, which
`smoke.ts` parses) is unchanged.

`VersionInfo.ClientProtocol` declares the server contract;
`SUPPORTED_CLIENT_PROTOCOLS` declares client support. The protocol is compiled in,
not an operator override. `FirstCompatibleClient` stays 1.6.2 for protocol 1.
`MIN_CLIENT_VERSION` can raise the operator's minimum (for example, to require a
security fix); `RECOMMENDED_CLIENT_VERSION` names the release desktop apps update to
(see Desktop updates).
Neither a newer server release nor a different recommendation alone blocks access.

## Local real-backend test

Requires Docker, Bun, Rust with `wasm32-unknown-unknown`, and Python 3.12+.

```sh
cargo build --manifest-path server/Cargo.toml --target wasm32-unknown-unknown --release --locked
docker build -f server/Dockerfile.module -t letschat-compat-module:candidate server
docker build -f core-api/Dockerfile -t letschat-compat-core:candidate core-api
python3 tests/compatibility/run.py
```

The runner renders production Compose without loading `.env`, assigns a random
project name, fresh volumes/networks, and random loopback ports. It removes only
that project on exit. Authentication, generated bindings, the client's complete
subscription list, channel messages, DMs, and voice-token issuance are real.
No production or existing development database is used. `--schema-out FILE` saves the
published module definition for `contract.py`; `--upgrade` (with `--backend-source`,
`--core-image`, `--module-image` of a release) upgrades that release's data in place
to the candidate and repeats the smoke. It does not test actual
media transport; the existing RTC suite covers that separately.

Candidate backends with `chat-edge` exercise the public gateway. Add
`--check-revocation` to verify compressed subscriptions, password-change socket
closure, stale credential/ticket rejection and fresh-login recovery against the
real stack. Older backend source trees without `chat-edge` retain direct access
for the historical compatibility matrix.

## Real app UI testing

To keep the disposable stack alive after its smoke test:

```sh
python3 tests/compatibility/run.py --session-file /tmp/letschat-compat-ui-session.json
```

The private session file contains the local discovery URL and generated test-account
credentials. Use a fresh local frontend origin or isolated desktop QA application;
connect to that URL through normal setup. The runner pins both published ports so
container restarts preserve the selected endpoints. Removing the session file ends
the runner and removes its containers and volumes. Never commit the session file.
This mode supports authentication and messaging UI checks; it does not start a
media server for voice calls.

## Release gate

The reusable Backend compatibility workflow runs on PRs and before **both** backend
image publication and desktop release creation. Every job must succeed: the full
API suite (including PostgreSQL, MinIO and FFmpeg smoke tests), Rust module unit
tests, the complete SpacetimeDB authorization suite, frontend checks, and
`matrix.py`. Backend/security tests use `.github/compose.backend-tests.yml` with
fresh services, random loopback ports and no existing data mounts. The CLI comes
from the pinned server image; the suite publishes the candidate WASM into a
throwaway database. Services and volumes are removed even after a test failure.

The compatibility matrix runs candidate/candidate first, then, for the oldest and
latest published backend in the declared family:

1. **Candidate client → released backend**, using the release's own Compose file and images.
2. **Client contract** (`contract.py`): every reducer, procedure, public view and public
   table of the released module must still exist in the candidate with an identical
   signature. Additions are fine; removing or changing one fails unless the candidate
   starts a new protocol family. This is exhaustive, unlike the smoke flow, and
   SpacetimeDB's own publish check does not cover it: it flags column changes but not
   reducer arguments, and production publishes with `--yes`.
3. **In-place upgrade** (`run.py --upgrade`): the released backend's data, written by
   the smoke, is upgraded to the candidate on the same volumes the way production does
   it (new images, `module-init` republishes, EF migrations run). Both the released
   client and the candidate client must then read the pre-upgrade messages and DMs
   and complete the smoke.

Each released client uses its own SDK and generated bindings. Missing baselines or
unavailable GitHub metadata fail the gate rather than silently reducing coverage. The
first family release runs candidate/candidate only because no released family baseline
exists yet. A baseline counts only once its GitHub release is published (not a draft).

For the matrix, fetch all git tags and provide `GITHUB_TOKEN` if needed for the
read-only Releases API.

## Desktop updates

The desktop app follows its servers, not the newest release. At start, every six
hours, and when a server is saved or selected, it reads `recommendedClient` from
the discovery document of every saved server and takes the highest valid version.
A backend recommends the app released with it unless the operator sets
`RECOMMENDED_CLIENT_VERSION`, so an app whose servers stay on an old release for
months stays on that release's client: the pair that was tested together.

If that version is newer than the installed app, the app loads exactly that
release's update metadata (`releases/download/v<version>/latest.json`, signed with
the Tauri updater key) and offers it; it installs only when the user chooses
"Restart to update". It never downgrades, never installs a draft (a draft has no
public download), and ignores metadata that names a different version. A server
only supplies a version number: the download location and the signing key are
compiled into the app, so a hostile server can at most name another published
release.

One install serves all saved servers. With servers on different releases the app
follows the newest recommendation, so that client must still work with the older
backends: this is the candidate-client-against-released-backend half of the
matrix, and a new protocol family must stay in `SUPPORTED_CLIENT_PROTOCOLS`
until its predecessor's backends are retired. When a second family first exists,
extend the matrix to test the candidate client against each listed family.
Releases before 1.6.5 have no updater; those apps are replaced by hand once.

The release workflow creates the draft once, then every platform build uploads only
its installers and `.sig` files. The `updater-feed` job writes `latest.json` from
those signatures after all builds, so parallel builds cannot overwrite each other's
entries, and it fails when a platform is missing. Publish a release only when that
job is green; re-running a failed platform build re-runs it.

## Admission and recovery

All connection entry points use the same preflight. Known incompatibility blocks
credentials and realtime connections. Missing/malformed compatibility metadata or
a legacy discovery 404 requires explicit “Connect anyway”; the acknowledgment is
in memory only and resets with host/metadata changes or reload. Timeouts/5xx errors
never count as permission. Original discovery roots are retained for saved hosts;
older entries fall back to their auth URL. Endpoint changes still require trust
confirmation. A failed proposed switch retains the current session.

Manual recovery links lead to the selected backend's download page or advertised
HTTP(S) web client.

UI verification: use `tests/ui/compatibility.html` on the local Vite server. Check
legacy acknowledgment/cancel, incompatible download messaging, retry, hosted-web
recovery, narrow screens and keyboard focus. The fixture isolates storage and
never contacts a backend.

Fixture parameters: `state=compatible|incompatible|legacy|legacy-metadata|unreachable`
(`legacy` returns 404; `legacy-metadata` models the v1.5.0 discovery response without
`clientProtocol`). Add `hosted` to exercise hosted-web startup. Use `entry=saved`,
`entry=startup`, or `entry=setup` for saved selection, restored connection startup,
or manual discovery. For browser join links, use `entry=join` and the normal
`s`, `a`, `l`, `d` query parameters pointing to the fixture endpoints.

See [verification.md](verification.md) for the executed checks and remaining gaps.
