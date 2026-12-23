use spacetimedb::{ConnectionId, Identity, ScheduleAt, SpacetimeType, Timestamp};

use crate::reducers::voice::reveal_voice_participant;

#[derive(SpacetimeType, Clone, PartialEq, Eq)]
pub enum Role {
    Member,
    Moderator,
    Owner,
}

#[derive(SpacetimeType, Clone, PartialEq, Eq)]
pub enum ChannelKind {
    Text,
    Voice,
    Announcement,
}

#[derive(SpacetimeType, Clone, PartialEq, Eq)]
pub enum FriendStatus {
    Pending,
    Accepted,
}

#[derive(SpacetimeType, Clone, PartialEq, Eq)]
pub enum InvitePolicy {
    ModeratorsOnly,
    Everyone,
}

/// Who may call `create_server`. Set on the `SystemSettings` singleton and
/// editable by any user with `User.is_admin = true`.
#[derive(SpacetimeType, Clone, PartialEq, Eq)]
pub enum SpaceCreatePolicy {
    /// Default — preserves the historical behaviour where any signed-in user
    /// can create unlimited spaces.
    Anyone,
    /// Only users with `User.is_admin = true` can create spaces.
    AdminsOnly,
}

/// Instance-wide chat-domain settings (singleton, primary key fixed at 1).
/// Seeded by the `init` lifecycle reducer on first module publish.
#[spacetimedb::table(accessor = system_settings, public)]
pub struct SystemSettings {
    #[primary_key]
    pub id: u8,
    pub space_create_policy: SpaceCreatePolicy,
    /// The OIDC issuer (`iss` claim) that core-api signs SpacetimeDB tokens
    /// with. When set, `register_user` accepts only callers whose token came
    /// from it — which is what stops a self-minted / anonymous SpacetimeDB
    /// identity from creating an account, and transitively from doing anything
    /// at all, because every other client-callable reducer requires a `User`
    /// row (`require_account`).
    ///
    /// `None` means no registration at all (fail-closed). Existing users keep
    /// working because only `register_user` checks it; core-api pushes the real
    /// value via `set_trusted_issuer` as soon as it starts.
    #[default(None::<String>)]
    pub trusted_issuer: Option<String>,
}

/// An admin grant for an account that has not created its chat-side `User` row
/// yet. Core-api syncs its Admin role during sign-in, before the client connects
/// and calls `register_user`; keeping the grant here makes that ordering safe.
/// The row is consumed atomically by `register_user` and is never client-visible.
#[spacetimedb::table(accessor = pending_admin_grant)]
pub struct PendingAdminGrant {
    #[primary_key]
    pub identity: Identity,
}

/// Records the identity of the archive replication worker (storage-tiering,
/// plan 2). Singleton, primary key fixed at 1; a row existing == a worker
/// identity is registered. The `archive_*` views and (later) the eviction /
/// restore reducers recognise this identity and serve it the full dataset that
/// the scoped `my_*` views deliberately withhold.
///
/// Public so the gated views can read it to compare against `ctx.sender()`.
/// The identity is not a secret (identities are public); only the worker's
/// *token* grants the identity, and that lives outside the module. Set by an
/// instance admin via `set_archive_service_identity` once the worker has
/// connected and reported its identity — same bootstrap shape as the core-api
/// service token.
#[spacetimedb::table(accessor = archive_service, public)]
pub struct ArchiveService {
    #[primary_key]
    pub id: u8,
    pub service_identity: Identity,
}

/// Per-account rate-limit state, one row per account and bucket (see
/// `limits.rs`). Private bookkeeping, never read by clients.
#[spacetimedb::table(accessor = rate_limit)]
pub struct RateLimit {
    /// `<identity hex>:<bucket>`
    #[primary_key]
    pub key: String,
    /// GCRA theoretical arrival time, micros since the Unix epoch.
    pub tat_micros: i64,
}

/// Module-managed id allocation for the `#[auto_inc]` tables, keyed by table
/// name (`"message"`, `"server"`, …).
///
/// Why this exists: an archive rebuild restores rows verbatim with their
/// original ids, but SpacetimeDB's auto-inc sequences are NOT advanced by an
/// explicit insert (the SDK warns about exactly this: insert above the
/// sequence and "the sequence will eventually catch up, allocate a value
/// that's already present"). After a `--delete-data` republish the sequences
/// restart near 1, so the first organic insert collides with a restored row
/// and panics the reducer — the whole instance returns HTTP 530.
///
/// There is no API anywhere (module SDK, ABI, or SQL) to set a sequence, so
/// the module owns allocation instead: a counter row here overrides auto-inc
/// for that table. No counter row == auto-inc as before, so an instance that
/// has never been rebuilt is completely unaffected.
///
/// Private: purely internal bookkeeping, never read by clients.
#[spacetimedb::table(accessor = id_counter)]
pub struct IdCounter {
    #[primary_key]
    pub table_name: String,
    /// The id handed out by the next `next_id!` call for this table.
    pub next_id: u64,
}

// Private: clients read the directory of people they can actually see (members
// of shared spaces, friends, join-requesters they moderate, DM-invite
// counterparties) through the `my_visible_users` view, instead of enumerating
// every account on the instance. Username → identity lookups for adding friends
// go through the `send_friend_request_by_username` reducer server-side.
#[spacetimedb::table(accessor = user)]
pub struct User {
    #[primary_key]
    pub identity: Identity,
    #[unique]
    pub username: String,
    pub display_name: String,
    pub avatar_url: Option<String>,
    #[index(btree)]
    pub created_at: Timestamp,
    /// Instance-level admin flag (independent of per-server Owner/Moderator).
    /// Gates `set_space_create_policy`, `set_user_admin`, and the policy
    /// check in `create_server`. Default is `false`; the `init` reducer inserts
    /// a dedicated admin row for the module owner, while `set_user_admin`
    /// manages every later grant or revocation.
    #[default(false)]
    pub is_admin: bool,
    /// Instance-level lockout. `true` makes `require_account` refuse every
    /// client-callable reducer, so an account an admin disabled stops acting on
    /// the chat side immediately rather than when its (long-lived) SpacetimeDB
    /// token happens to expire. Pushed by core-api from `AccountStatus`.
    #[default(false)]
    pub suspended: bool,
    /// Lowest token generation this account still accepts. A caller's token
    /// must carry a `gen` claim of at least this value.
    ///
    /// This is what makes a password reset actually end the attacker's session:
    /// core-api increments the account's generation on every credential change
    /// and pushes the new floor here, so the stolen token — minted at a lower
    /// generation — stops being accepted on the very next reducer call.
    ///
    /// Deliberately a monotonic counter rather than an opaque stamp, because
    /// the comparison has to fail OPEN. If the push to this module fails (it is
    /// best-effort — SpacetimeDB may be briefly unreachable), the floor stays
    /// behind while the user's fresh token is already at the higher generation.
    /// `>=` still admits them and a later push closes the gap; an equality test
    /// would instead lock the legitimate user out of chat with no signal.
    ///
    /// `0` means "never revoked" and skips the check entirely — the state every
    /// account starts in, and the state an upgraded instance arrives in.
    #[default(0u64)]
    pub min_token_generation: u64,
}

// Private: clients read servers they're a member of (or that are discoverable)
// through the `my_servers` view. The base table is owner/module-only so the
// `/sql` endpoint and raw subscriptions can't enumerate every space.
#[spacetimedb::table(accessor = server)]
pub struct Server {
    #[primary_key]
    #[auto_inc]
    pub id: u64,
    pub name: String,
    #[index(btree)]
    pub owner_identity: Identity,
    pub invite_policy: InvitePolicy,
    pub icon_url: Option<String>,
    pub created_at: Timestamp,
    /// Opt-in: when true the space is listed on the "Discover" surface for
    /// non-members. Owner-controlled via `set_server_discovery`. Default off.
    /// Indexed so the Discover views can pull the discoverable set without a
    /// full-table scan (view handles are index-only).
    #[index(btree)]
    #[default(false)]
    pub is_discoverable: bool,
    /// Short blurb shown on the Discover card (≤280 chars, enforced at the
    /// reducer). Only meaningful when `is_discoverable`.
    #[default(None::<String>)]
    pub description: Option<String>,
    /// Up to 5 lowercased topic tags (≤24 chars each), used to filter the
    /// Discover surface. Owner-controlled via `set_server_tags`. `None` ==
    /// no tags (a Vec column can't carry a const default).
    #[default(None::<Vec<String>>)]
    pub tags: Option<Vec<String>>,
}

// Private: `my_server_members` exposes only members of spaces the caller belongs
// to; Discover receives aggregate counts from `discover_server_member_counts`.
// Keeps the full membership graph off the public `/sql` surface.
#[spacetimedb::table(
    accessor = server_member,
    index(accessor = by_server_and_user, btree(columns = [server_id, user_identity]))
)]
pub struct ServerMember {
    #[primary_key]
    pub member_key: String,
    #[index(btree)]
    pub server_id: u64,
    #[index(btree)]
    pub user_identity: Identity,
    pub role: Role,
    pub joined_at: Timestamp,
    pub timeout_until: Option<Timestamp>,
}

// Private: enforced server-side in reducers; the `my_bans` view exposes a
// space's ban list only to its moderators (the ban-list modal). Stays off the
// public surface.
#[spacetimedb::table(
    accessor = ban,
    index(accessor = by_server_and_user, btree(columns = [server_id, user_identity]))
)]
pub struct Ban {
    #[primary_key]
    pub ban_key: String,
    #[index(btree)]
    pub server_id: u64,
    #[index(btree)]
    pub user_identity: Identity,
    pub banned_by: Identity,
    pub reason: Option<String>,
    pub banned_at: Timestamp,
}

/// A non-member's pending request to join a discoverable, invite-only space.
/// A row existing == the request is pending; approving creates a `ServerMember`
/// and removes the row, declining/cancelling just removes it.
// Private: the `my_join_requests` view returns the caller's own requests plus
// requests for spaces they moderate. Stops anyone from listing who asked to
// join where.
#[spacetimedb::table(accessor = join_request)]
pub struct JoinRequest {
    /// "{server_id}:{user_identity}" — one request per user per space.
    #[primary_key]
    pub request_key: String,
    #[index(btree)]
    pub server_id: u64,
    #[index(btree)]
    pub user_identity: Identity,
    pub created_at: Timestamp,
    /// A moderator declined this request. The row is kept (not deleted) so the
    /// requester gets feedback; re-requesting flips it back to pending. Appended
    /// last so the migration stays additive.
    #[default(false)]
    pub declined: bool,
}

/// A named, colored set of permissions within one space (see `permissions.rs`).
/// Members can hold several; a higher `position` outranks a lower one, and the
/// owner outranks every role. Each space has exactly one `legacy_moderator`
/// role: the role that `ServerMember.role == Moderator` mirrors, so clients
/// that only know the three fixed roles keep working.
// Private: members of the space read it through `my_space_roles`.
#[spacetimedb::table(accessor = space_role)]
pub struct SpaceRole {
    #[primary_key]
    #[auto_inc]
    pub id: u64,
    #[index(btree)]
    pub server_id: u64,
    pub name: String,
    /// `#rrggbb`, or `None` for the default name color.
    pub color: Option<String>,
    /// Bit set of `permissions::*`.
    pub permissions: u64,
    pub position: u32,
    pub legacy_moderator: bool,
    pub created_at: Timestamp,
}

/// One member holding one role.
// Private: members of the space read it through `my_space_member_roles`.
#[spacetimedb::table(accessor = space_member_role)]
pub struct SpaceMemberRole {
    /// "{role_id}:{user_identity}"
    #[primary_key]
    pub assignment_key: String,
    #[index(btree)]
    pub role_id: u64,
    #[index(btree)]
    pub server_id: u64,
    #[index(btree)]
    pub user_identity: Identity,
}

/// A role allowed into a restricted channel (`Channel.moderator_only`, which
/// now means "restricted"). Members holding none of a restricted channel's
/// roles neither see nor join it, unless they can manage channels.
// Private: read through `my_channel_role_access`.
#[spacetimedb::table(accessor = channel_role_access)]
pub struct ChannelRoleAccess {
    /// "{channel_id}:{role_id}"
    #[primary_key]
    pub access_key: String,
    #[index(btree)]
    pub channel_id: u64,
    #[index(btree)]
    pub role_id: u64,
    #[index(btree)]
    pub server_id: u64,
}

/// Who changed what in a space: settings, channels, members, invites, join
/// requests, pins and moderator message deletions. Written by `audit()` in
/// helpers.rs, capped per space (oldest dropped first), removed with the space.
///
/// Not mirrored to the cold archive, so an archive rebuild starts it empty.
// Private: the `my_space_audit_log` view shows a space's entries only to its
// moderators and owner.
#[spacetimedb::table(accessor = space_audit_entry)]
pub struct SpaceAuditEntry {
    #[primary_key]
    #[auto_inc]
    pub id: u64,
    #[index(btree)]
    pub server_id: u64,
    pub actor_identity: Identity,
    /// Stable key such as `member.ban` or `channel.create`; the client words it.
    pub action: String,
    pub target_identity: Option<Identity>,
    /// The target's username when the entry was written, so the log still names
    /// people who have since been kicked or banned and are no longer visible.
    pub target_username: Option<String>,
    /// Action-specific context: a channel or space name, a role, a ban reason.
    pub detail: Option<String>,
    pub created_at: Timestamp,
}

// Private: invite tokens are bearer credentials. The `my_invites` view shows
// invites for spaces the caller belongs to (management UI); joining happens via
// the `use_invite` reducer with the token, so clients never need to read the
// table to accept. Keeps tokens off the public `/sql` surface.
#[spacetimedb::table(accessor = invite)]
pub struct Invite {
    #[primary_key]
    pub token: String,
    #[index(btree)]
    pub server_id: u64,
    pub created_by: Identity,
    pub expires_at: Timestamp,
    pub max_uses: Option<u32>,
    pub use_count: u32,
    pub allowed_usernames: Vec<String>,
}

#[derive(SpacetimeType, Clone, PartialEq, Eq)]
pub enum DmInviteStatus {
    Pending,
    Accepted,
    Declined,
}

// Private: the `my_dm_server_invites` view returns invites the caller sent or
// received.
#[spacetimedb::table(
    accessor = dm_server_invite,
    index(accessor = by_recipient, btree(columns = [recipient_identity])),
    index(accessor = by_sender, btree(columns = [sender_identity]))
)]
pub struct DmServerInvite {
    #[primary_key]
    #[auto_inc]
    pub id: u64,
    pub server_id: u64,
    pub invite_token: String,
    pub sender_identity: Identity,
    pub recipient_identity: Identity,
    pub status: DmInviteStatus,
    pub created_at: Timestamp,
}

// Private: the `my_channels` view returns channels for spaces the caller is a
// member of. Keeps every space's channel layout off the public surface.
#[spacetimedb::table(
    accessor = channel,
    index(accessor = by_server_and_position, btree(columns = [server_id, position]))
)]
pub struct Channel {
    #[primary_key]
    #[auto_inc]
    pub id: u64,
    #[index(btree)]
    pub server_id: u64,
    pub name: String,
    pub kind: ChannelKind,
    pub position: u32,
    /// Restricted channel: only the roles in `channel_role_access` (plus the
    /// owner and members who can manage channels) see it. Named for its
    /// original meaning, moderators only, which old clients still show.
    pub moderator_only: bool,
    #[default(None::<String>)]
    pub section: Option<String>,
}

// Private: clients read messages for channels in spaces they belong to via the
// `my_channel_messages` view. The base table is module-only so neither raw
// subscriptions nor `/sql` can read every channel's history.
#[spacetimedb::table(
    accessor = message,
    index(accessor = by_channel_and_sent_at, btree(columns = [channel_id, sent_at]))
)]
pub struct Message {
    #[primary_key]
    #[auto_inc]
    pub id: u64,
    #[index(btree)]
    pub channel_id: u64,
    pub sender_identity: Identity,
    pub content: String,
    pub sent_at: Timestamp,
    pub edited_at: Option<Timestamp>,
    pub deleted: bool,
}

// Private: pinned messages for channels in spaces the caller belongs to, via the
// `my_pinned_messages` view. Additive table — no destructive migration.
#[spacetimedb::table(accessor = pinned_message)]
pub struct PinnedMessage {
    #[primary_key]
    #[auto_inc]
    pub pin_id: u64,
    #[index(btree)]
    pub channel_id: u64,
    /// A message can be pinned at most once (unique gives the lookup accessor
    /// used by `pin_message` / `unpin_message`).
    #[unique]
    pub message_id: u64,
    pub pinned_by: Identity,
    pub pinned_at: Timestamp,
}

// Private: the `my_voice_participants` view returns voice presence for channels
// in spaces the caller belongs to.
#[spacetimedb::table(
    accessor = voice_participant,
    index(accessor = by_channel_and_user, btree(columns = [channel_id, user_identity]))
)]
pub struct VoiceParticipant {
    #[primary_key]
    pub voice_key: String,
    #[index(btree)]
    pub channel_id: u64,
    #[index(btree)]
    pub user_identity: Identity,
    pub joined_at: Timestamp,
    pub muted: bool,
    pub deafened: bool,
    pub sharing_screen: bool,
    pub sharing_camera: bool,
    /// The SpacetimeDB connection that claimed this presence. Voice presence is
    /// connection-scoped: `client_disconnected` sweeps the rows of the dying
    /// connection, so a killed app / dropped socket can never leave a ghost
    /// participant behind. `None` only on legacy rows from before this field
    /// (or one-off non-socket calls); those are swept on any disconnect of the
    /// same identity.
    #[default(None::<ConnectionId>)]
    pub connection_id: Option<ConnectionId>,
}

#[spacetimedb::table(accessor = friend)]
pub struct Friend {
    #[primary_key]
    pub pair_key: String,
    #[index(btree)]
    pub user_a: Identity,
    #[index(btree)]
    pub user_b: Identity,
    pub status: FriendStatus,
    pub requested_by: Identity,
    pub updated_at: Timestamp,
}

#[spacetimedb::table(accessor = block)]
pub struct Block {
    #[primary_key]
    pub block_key: String,
    #[index(btree)]
    pub blocker: Identity,
    #[index(btree)]
    pub blocked: Identity,
    pub created_at: Timestamp,
}

// Private: DMs are the most sensitive rows in the system. The
// `my_direct_messages` view returns only conversations the caller is a party to
// (sender or recipient). The standalone sender/recipient indexes let that view
// filter without scanning the whole table.
#[spacetimedb::table(
    accessor = direct_message,
    index(accessor = by_sender_recipient_sent_at, btree(columns = [sender_identity, recipient_identity, sent_at]))
)]
pub struct DirectMessage {
    #[primary_key]
    #[auto_inc]
    pub id: u64,
    #[index(btree)]
    pub sender_identity: Identity,
    #[index(btree)]
    pub recipient_identity: Identity,
    pub content: String,
    pub sent_at: Timestamp,
    pub edited_at: Option<Timestamp>,
    pub deleted_by_sender: bool,
    pub deleted_by_recipient: bool,
}

/// Derived, authoritative links from chat-domain rows to MinIO objects.
///
/// The bytes and upload bookkeeping live in core-api/PostgreSQL; this table is
/// updated in the same SpacetimeDB transaction as the message/profile/space it
/// belongs to. The cleanup worker can therefore distinguish a live object from
/// an abandoned confirmed upload without trusting a client callback.
#[spacetimedb::table(
    accessor = storage_reference,
    index(accessor = by_owner_key, btree(columns = [owner_key])),
    index(accessor = by_storage_key, btree(columns = [storage_key]))
)]
pub struct StorageReference {
    #[primary_key]
    pub reference_key: String,
    pub owner_key: String,
    pub storage_key: String,
}

/// Singleton proving the derived reference table has been rebuilt after the
/// table was introduced or after a destructive module restore.
#[spacetimedb::table(accessor = storage_reference_state)]
pub struct StorageReferenceState {
    #[primary_key]
    pub id: u8,
    pub ready: bool,
}

/// Last time an `archive_restore_*` reducer added reference-bearing rows. A
/// rebuild during an in-flight archive restore would see users but not yet
/// their messages and let cleanup delete live attachments, so the rebuild
/// waits for a quiet period after the most recent restore batch.
#[spacetimedb::table(accessor = storage_restore_fence)]
pub struct StorageRestoreFence {
    #[primary_key]
    pub id: u8,
    pub last_restore_at: Timestamp,
}

/// Permanent tombstone acquired atomically only while a storage key has no
/// live reference. Reference reducers reject claimed keys, closing the race
/// between garbage-collection lookup and MinIO deletion.
#[spacetimedb::table(
    accessor = storage_deletion_claim,
    index(accessor = by_batch_id, btree(columns = [batch_id]))
)]
pub struct StorageDeletionClaim {
    #[primary_key]
    pub storage_key: String,
    pub claimed_at: Timestamp,
    pub batch_id: String,
}

/// Latest bounded cleanup batch for an admin identity. The protected claim
/// view uses this to avoid materializing the permanent tombstone history.
#[spacetimedb::table(accessor = storage_cleanup_batch)]
pub struct StorageCleanupBatch {
    #[primary_key]
    pub requester: Identity,
    pub batch_id: String,
}

#[spacetimedb::table(
    accessor = dm_voice_participant,
    index(accessor = by_room_and_user, btree(columns = [room_key, user_identity]))
)]
pub struct DmVoiceParticipant {
    #[primary_key]
    pub dm_voice_key: String,
    #[index(btree)]
    pub room_key: String,
    #[index(btree)]
    pub user_a: Identity,
    #[index(btree)]
    pub user_b: Identity,
    #[index(btree)]
    pub user_identity: Identity,
    pub joined_at: Timestamp,
    pub muted: bool,
    pub deafened: bool,
    pub sharing_screen: bool,
    pub sharing_camera: bool,
    /// See `VoiceParticipant::connection_id` — same connection-scoped cleanup.
    #[default(None::<ConnectionId>)]
    pub connection_id: Option<ConnectionId>,
}

/// Marks call presence whose LiveKit connection is not up yet. The row in the
/// presence table has to exist first, because core-api checks it before issuing
/// a call token; until the client reports its state at the end of the join, the `my_*_voice_participants`
/// views show that presence only to its owner. Scheduled, so somebody whose app
/// never reports (older clients after a reconnect) still appears in the end.
#[spacetimedb::table(accessor = voice_connecting, scheduled(reveal_voice_participant))]
pub struct VoiceConnecting {
    #[primary_key]
    #[auto_inc]
    pub scheduled_id: u64,
    pub scheduled_at: ScheduleAt,
    /// `"<channel|dm|group>:<key of the presence row>"`.
    #[unique]
    pub presence_key: String,
}

/// One row per live client connection, so `client_disconnected` can tell
/// whether the identity still has another one open before marking it offline
/// (BUG_ANALYSIS D2). Private; only lifecycle reducers touch it.
#[spacetimedb::table(accessor = client_connection)]
pub struct ClientConnection {
    #[primary_key]
    pub connection_id: ConnectionId,
    #[index(btree)]
    pub identity: Identity,
}

#[spacetimedb::table(accessor = presence_state)]
pub struct PresenceState {
    #[primary_key]
    pub identity: Identity,
    pub online: bool,
    #[index(btree)]
    pub last_interaction_at: Timestamp,
    pub updated_at: Timestamp,
}

#[spacetimedb::table(
    accessor = typing_state,
    index(accessor = by_scope, btree(columns = [scope_key])),
    index(accessor = by_user, btree(columns = [user_identity]))
)]
pub struct TypingState {
    #[primary_key]
    pub typing_key: String,
    pub scope_key: String,
    pub user_identity: Identity,
    #[index(btree)]
    pub updated_at: Timestamp,
}

#[spacetimedb::table(
    accessor = read_state,
    index(accessor = by_scope, btree(columns = [scope_key])),
    index(accessor = by_user, btree(columns = [user_identity]))
)]
pub struct ReadState {
    #[primary_key]
    pub read_key: String,
    pub scope_key: String,
    pub user_identity: Identity,
    pub last_read_at: Timestamp,
    #[index(btree)]
    pub updated_at: Timestamp,
}

// ─── Group DMs (.claude/plans/group-dms.md) ──────────────────────────────────
//
// A group conversation of 3–10 people outside any space. All four tables are
// private: clients read them through the `my_group*` views, which return only
// groups the caller is a current member of. The E2EE plan addresses a group as
// the conversation `group:<id>`, the same scope key typing and read state use.

#[spacetimedb::table(accessor = group_conversation)]
pub struct GroupConversation {
    #[primary_key]
    #[auto_inc]
    pub id: u64,
    /// `None` = the client shows the member names instead.
    pub name: Option<String>,
    pub owner_identity: Identity,
    #[index(btree)]
    pub created_at: Timestamp,
}

#[spacetimedb::table(accessor = group_member)]
pub struct GroupMember {
    /// `"<group_id>:<identity>"` — one row per member.
    #[primary_key]
    pub member_key: String,
    #[index(btree)]
    pub group_id: u64,
    #[index(btree)]
    pub user_identity: Identity,
    pub added_by: Identity,
    pub joined_at: Timestamp,
}

#[spacetimedb::table(accessor = group_message)]
pub struct GroupMessage {
    #[primary_key]
    #[auto_inc]
    pub id: u64,
    #[index(btree)]
    pub group_id: u64,
    pub sender_identity: Identity,
    pub content: String,
    pub sent_at: Timestamp,
    pub edited_at: Option<Timestamp>,
}

/// Same connection-scoped presence as `VoiceParticipant`: `client_disconnected`
/// sweeps the rows of the dying connection.
#[spacetimedb::table(accessor = group_voice_participant)]
pub struct GroupVoiceParticipant {
    /// `"<group_id>:<identity>"`.
    #[primary_key]
    pub voice_key: String,
    #[index(btree)]
    pub group_id: u64,
    #[index(btree)]
    pub user_identity: Identity,
    pub joined_at: Timestamp,
    pub muted: bool,
    pub deafened: bool,
    pub sharing_screen: bool,
    pub sharing_camera: bool,
    pub connection_id: Option<ConnectionId>,
}
