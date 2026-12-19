# Claude Code guidance

Use the repository's canonical documents instead of copying their content into
this file:

- [`README.md`](../README.md) — local setup and common commands
- [`CODEBASE.md`](CODEBASE.md) — current architecture, request flows, repository
  map, and verification matrix
- [`SECURITY.md`](SECURITY.md) — trust boundaries and security invariants
- [`DEPLOYMENT.md`](DEPLOYMENT.md) — production configuration and operations
- [`CODING_RULES.md`](CODING_RULES.md) — implementation and UI rules
- [`Findings/BUG_ANALYSIS.md`](../Findings/BUG_ANALYSIS.md) — open findings and remediation status
- [`core-api/README.md`](../core-api/README.md) — control-plane development

Apply the document relevant to the code being changed. In particular:

- `core-api` is the sole identity and control-plane backend. The removed Rust
  `auth-service` is relevant only to the retained legacy import tool.
- Never edit `src/generated/` manually; change the SpacetimeDB module and run
  `bun run spacetime:generate`.
- Preserve compatibility for persisted data, HTTP APIs, and SpacetimeDB
  reducers. UI component and file names are not compatibility boundaries.
- Treat client checks as UX only. Authorization belongs in `core-api` or a
  SpacetimeDB reducer.
- Do not bypass a destructive SpacetimeDB publish prompt. Prefer additive
  schema changes unless a tested archive rebuild is explicitly part of the
  migration.

## Release notes

Every PR that bumps the version adds `docs/releases/v<version>.md`. The Release
workflow puts it below the download table of the draft GitHub release, and the
`version-bumped` check fails without both sections. Cover everything since the
last published release. If the version changes before the merge, rename the
file. After the draft exists, edit the release itself as well; the workflow
does not update it. Sections (see `docs/releases/v1.14.1.md`):

- **Upgrading a server**: the upgrade commands. When the release raises
  `LETSCHAT_COMPOSE_REVISION`, download the new Compose files first, as in
  `wget -O docker-compose.prod.base.yml https://github.com/da-stoaz/letschat/releases/latest/download/docker-compose.prod.base.yml`,
  then run `docker compose pull && docker compose up -d`. Say what is missing
  if that step is skipped, give the pinned variant (`releases/download/v<version>/`
  plus `LETSCHAT_VERSION`), say whether calls drop, and link to
  https://letschat.stoaz.net/breaking-changes. Without a Compose change, the
  commands are just `docker compose pull && docker compose up -d`.
- **What's new**: user-facing changes, one line each, including which older
  apps lose features.

A release that changes the Compose files or needs an upgrade step also gets an
entry in `site/src/pages/breaking-changes.astro`, in the same PR.

Plans under `.claude/plans/` are proposals, not descriptions of current
behavior. Check each plan's status and revalidate it against the current code
before implementing it.
