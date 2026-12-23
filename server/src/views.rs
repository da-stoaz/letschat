use std::collections::{HashMap, HashSet};
use std::ops::Bound;

use spacetimedb::{Identity, SpacetimeType, Timestamp, ViewContext};

use crate::helpers::is_control_plane;
use crate::permissions::{
    channel_visible, view_channel_allowed_roles, view_standing, BAN_MEMBERS, MANAGE_INVITES,
    MANAGE_JOIN_REQUESTS, VIEW_AUDIT_LOG,
};
use crate::schema::{
    Ban, Block, Channel, DirectMessage, DmServerInvite, DmVoiceParticipant, Friend, FriendStatus,
    GroupConversation, GroupMember, GroupMessage, GroupVoiceParticipant, Invite, JoinRequest, Message, PinnedMessage, PresenceState, ReadState, Server,
    ServerMember, SpaceAuditEntry, SpaceRole, SpaceMemberRole, ChannelRoleAccess, StorageDeletionClaim, TypingState, User, VoiceParticipant, archive_service__view,
    ban__view, block__view, channel__view, direct_message__view, dm_server_invite__view,
    dm_voice_participant__view, friend__view, group_conversation__view, group_member__view,
    group_message__view, group_voice_participant__view, invite__view, join_request__view, message__view,
    pinned_message__view, presence_state__view, read_state__view, server__view,
    server_member__view, space_audit_entry__view, space_role__view, space_member_role__view, channel_role_access__view, storage_cleanup_batch__view, storage_deletion_claim__view,
    storage_reference_state__view, system_settings__view, typing_state__view, user__view, voice_connecting__view, voice_participant__view,
};

/// How many of the newest messages per channel — and per DM conversation — the
/// subscription carries. Anything older is fetched a page at a time through the
/// `load_older_*` procedures.
///
/// Unbounded, these two views handed every client the complete history of every
/// channel of every space it belongs to on every connect (BUG_ANALYSIS C3):
/// client memory and per-reconnect bandwidth grew without limit, and that full
/// set was the multiplier that made C1/C2 quadratic.
pub(crate) const RECENT_MESSAGE_WINDOW: usize = 200;

#[derive(SpacetimeType)]
pub struct DiscoverServerMemberCount {
    pub server_id: u64,
    pub member_count: u64,
}

/// The newest `RECENT_MESSAGE_WINDOW` of `rows`, oldest first.
///
/// ponytail: sorts the channel's whole history — the same scan the view already
/// did, it just no longer ships the result. The index accessors iterate
/// ascending only, so "newest N" needs the full range either way; worth
/// revisiting if view evaluation itself ever shows up in a server profile.
fn newest<T>(mut rows: Vec<T>, key: impl Fn(&T) -> (Timestamp, u64)) -> Vec<T> {
    rows.sort_by_key(key);
    let start = rows.len().saturating_sub(RECENT_MESSAGE_WINDOW);
    rows.split_off(start)
}

/// Server ids the caller is a member of. Shared by several scoped views below.
fn my_server_ids(ctx: &ViewContext) -> HashSet<u64> {
    ctx.db
        .server_member()
        .user_identity()
        .filter(ctx.sender())
        .map(|member| member.server_id)
        .collect()
}

/// Server ids where the caller holds `permission` (the owner holds all).
/// Shared by the views that expose moderation surfaces (invites, join
/// requests, bans, the audit log, visible users).
fn server_ids_with(ctx: &ViewContext, permission: u64) -> HashSet<u64> {
    my_server_ids(ctx)
        .into_iter()
        .filter(|server_id| {
            view_standing(ctx, *server_id, ctx.sender()).is_some_and(|standing| standing.has(permission))
        })
        .collect()
}

/// Group ids the caller is a current member of.
fn my_group_ids(ctx: &ViewContext) -> HashSet<u64> {
    ctx.db
        .group_member()
        .user_identity()
        .filter(ctx.sender())
        .map(|member| member.group_id)
        .collect()
}

/// Everyone in a group with the caller, the caller included.
fn group_co_members(ctx: &ViewContext) -> HashSet<Identity> {
    let mut identities = HashSet::new();
    for group_id in my_group_ids(ctx) {
        identities.extend(ctx.db.group_member().group_id().filter(group_id).map(|m| m.user_identity));
    }
    identities
}

fn parse_group_scope(scope_key: &str) -> Option<u64> {
    scope_key.strip_prefix("group:")?.parse::<u64>().ok()
}

fn normalize_identity(value: &str) -> String {
    value.trim().to_lowercase()
}

fn parse_channel_scope(scope_key: &str) -> Option<u64> {
    let raw = scope_key.strip_prefix("channel:")?;
    raw.parse::<u64>().ok()
}

fn parse_dm_scope(scope_key: &str) -> Option<(String, String)> {
    let raw = scope_key.strip_prefix("dm:")?;
    let mut parts = raw.split(':');
    let a = parts.next()?;
    let b = parts.next()?;
    if parts.next().is_some() {
        return None;
    }
    Some((normalize_identity(a), normalize_identity(b)))
}

#[spacetimedb::view(accessor = my_friends, public)]
pub fn my_friends(ctx: &ViewContext) -> Vec<Friend> {
    let me = ctx.sender();
    let mut rows: Vec<Friend> = ctx.db.friend().user_a().filter(me).collect();
    rows.extend(ctx.db.friend().user_b().filter(me));
    rows
}

#[spacetimedb::view(accessor = my_blocks, public)]
pub fn my_blocks(ctx: &ViewContext) -> Vec<Block> {
    ctx.db.block().blocker().filter(ctx.sender()).collect()
}

#[spacetimedb::view(accessor = my_dm_voice_participants, public)]
pub fn my_dm_voice_participants(ctx: &ViewContext) -> Vec<DmVoiceParticipant> {
    let me = ctx.sender();
    let mut rows: Vec<DmVoiceParticipant> =
        ctx.db.dm_voice_participant().user_a().filter(me).collect();
    rows.extend(ctx.db.dm_voice_participant().user_b().filter(me));
    rows.retain(|row| voice_visible(ctx, row.user_identity, "dm", &row.dm_voice_key));
    rows
}

/// People still connecting to a call (see `VoiceConnecting`) see their own
/// presence, which authorizes their call token; everyone else does not yet.
fn voice_visible(ctx: &ViewContext, user: Identity, kind: &str, key: &str) -> bool {
    user == ctx.sender()
        || ctx.db.voice_connecting().presence_key().find(format!("{kind}:{key}")).is_none()
}

#[spacetimedb::view(accessor = my_presence_states, public)]
pub fn my_presence_states(ctx: &ViewContext) -> Vec<PresenceState> {
    let me = ctx.sender();
    let mut allowed_identities = HashSet::<Identity>::new();
    allowed_identities.insert(me);

    let joined_server_ids: HashSet<u64> = ctx
        .db
        .server_member()
        .user_identity()
        .filter(me)
        .map(|row| row.server_id)
        .collect();

    for server_id in joined_server_ids {
        for member in ctx.db.server_member().server_id().filter(server_id) {
            allowed_identities.insert(member.user_identity);
        }
    }

    for friend in ctx.db.friend().user_a().filter(me) {
        allowed_identities.insert(friend.user_b);
    }
    for friend in ctx.db.friend().user_b().filter(me) {
        allowed_identities.insert(friend.user_a);
    }
    allowed_identities.extend(group_co_members(ctx));

    let mut rows = Vec::<PresenceState>::new();
    for identity in allowed_identities {
        if let Some(row) = ctx.db.presence_state().identity().find(identity) {
            rows.push(row);
        }
    }
    rows
}

#[spacetimedb::view(accessor = my_typing_states, public)]
pub fn my_typing_states(ctx: &ViewContext) -> Vec<TypingState> {
    let me = ctx.sender();
    let me_normalized = normalize_identity(&me.to_string());
    let visible_channels: HashSet<u64> = my_channels(ctx).iter().map(|channel| channel.id).collect();

    let joined_server_ids: HashSet<u64> = ctx
        .db
        .server_member()
        .user_identity()
        .filter(me)
        .map(|row| row.server_id)
        .collect();

    let mut accepted_dm_partners = HashSet::<String>::new();
    for friend in ctx.db.friend().user_a().filter(me) {
        if friend.status == FriendStatus::Accepted {
            accepted_dm_partners.insert(normalize_identity(&friend.user_b.to_string()));
        }
    }
    for friend in ctx.db.friend().user_b().filter(me) {
        if friend.status == FriendStatus::Accepted {
            accepted_dm_partners.insert(normalize_identity(&friend.user_a.to_string()));
        }
    }

    let my_groups = my_group_ids(ctx);
    let mut allowed_typers = group_co_members(ctx);
    allowed_typers.insert(me);
    for server_id in &joined_server_ids {
        for member in ctx.db.server_member().server_id().filter(*server_id) {
            allowed_typers.insert(member.user_identity);
        }
    }
    for friend in ctx.db.friend().user_a().filter(me) {
        if friend.status == FriendStatus::Accepted {
            allowed_typers.insert(friend.user_b);
        }
    }
    for friend in ctx.db.friend().user_b().filter(me) {
        if friend.status == FriendStatus::Accepted {
            allowed_typers.insert(friend.user_a);
        }
    }

    let mut rows = Vec::<TypingState>::new();
    let mut seen = HashSet::<String>::new();
    for typer in allowed_typers {
        for row in ctx.db.typing_state().by_user().filter(typer) {
            if !seen.insert(row.typing_key.clone()) {
                continue;
            }

            if let Some(channel_id) = parse_channel_scope(&row.scope_key) {
                if visible_channels.contains(&channel_id) {
                    rows.push(row);
                }
                continue;
            }

            if let Some(group_id) = parse_group_scope(&row.scope_key) {
                if my_groups.contains(&group_id) {
                    rows.push(row);
                }
                continue;
            }

            if row.user_identity == me {
                rows.push(row);
                continue;
            }

            if let Some((a, b)) = parse_dm_scope(&row.scope_key) {
                if a != me_normalized && b != me_normalized {
                    continue;
                }
                let other = if a == me_normalized { b } else { a };
                if accepted_dm_partners.contains(&other) {
                    rows.push(row);
                }
            }
        }
    }

    rows
}

#[spacetimedb::view(accessor = my_read_states, public)]
pub fn my_read_states(ctx: &ViewContext) -> Vec<ReadState> {
    let visible_channels: HashSet<u64> = my_channels(ctx).iter().map(|channel| channel.id).collect();
    let my_groups = my_group_ids(ctx);
    ctx.db
        .read_state()
        .by_user()
        .filter(ctx.sender())
        .filter(|row| {
            parse_channel_scope(&row.scope_key).is_none_or(|id| visible_channels.contains(&id))
                && parse_group_scope(&row.scope_key).is_none_or(|id| my_groups.contains(&id))
        })
        .collect()
}

// ─── Space-scoped views (replace the formerly-public base tables) ──────────────

/// Spaces the caller can see: ones they're a member of, plus any space opted in
/// to Discover. Mirrors what the client already filters for `syncServers`
/// (joined) and `syncDiscover` (discoverable, not-joined).
#[spacetimedb::view(accessor = my_servers, public)]
pub fn my_servers(ctx: &ViewContext) -> Vec<Server> {
    let mut rows = Vec::<Server>::new();
    let mut seen = HashSet::<u64>::new();
    // Spaces the caller belongs to (looked up by id).
    for server_id in my_server_ids(ctx) {
        if let Some(server) = ctx.db.server().id().find(server_id) {
            if seen.insert(server.id) {
                rows.push(server);
            }
        }
    }
    // Spaces opted in to Discover.
    for server in ctx.db.server().is_discoverable().filter(true) {
        if seen.insert(server.id) {
            rows.push(server);
        }
    }
    rows
}

/// Members of spaces the caller belongs to. Discover cards use the aggregate
/// `discover_server_member_counts` view below and never receive member details.
#[spacetimedb::view(accessor = my_server_members, public)]
pub fn my_server_members(ctx: &ViewContext) -> Vec<ServerMember> {
    let mut rows = Vec::<ServerMember>::new();
    for server_id in my_server_ids(ctx) {
        rows.extend(ctx.db.server_member().server_id().filter(server_id));
    }
    rows
}

/// Aggregate counts for Discover cards. Exposes no identities, roles, join
/// timestamps, or moderation state from spaces the caller has not joined.
#[spacetimedb::view(accessor = discover_server_member_counts, public)]
pub fn discover_server_member_counts(ctx: &ViewContext) -> Vec<DiscoverServerMemberCount> {
    ctx.db
        .server()
        .is_discoverable()
        .filter(true)
        .map(|server| DiscoverServerMemberCount {
            server_id: server.id,
            member_count: ctx.db.server_member().server_id().filter(server.id).count() as u64,
        })
        .collect()
}

/// Channel messages only for channels the caller may see.
#[spacetimedb::view(accessor = my_channel_messages, public)]
pub fn my_channel_messages(ctx: &ViewContext) -> Vec<Message> {
    let mut rows = Vec::<Message>::new();
    for channel in my_channels(ctx) {
        let history: Vec<Message> = ctx.db.message().channel_id().filter(channel.id).collect();
        rows.extend(newest(history, |message| (message.sent_at, message.id)));
    }
    rows
}

/// Pinned messages only for channels the caller may see.
#[spacetimedb::view(accessor = my_pinned_messages, public)]
pub fn my_pinned_messages(ctx: &ViewContext) -> Vec<PinnedMessage> {
    let mut rows = Vec::<PinnedMessage>::new();
    for channel in my_channels(ctx) {
        rows.extend(ctx.db.pinned_message().channel_id().filter(channel.id));
    }
    rows
}

/// Direct messages the caller sent or received.
#[spacetimedb::view(accessor = my_direct_messages, public)]
pub fn my_direct_messages(ctx: &ViewContext) -> Vec<DirectMessage> {
    let me = ctx.sender();

    // Bounded per conversation, not per caller: one busy thread must not push
    // every other thread out of the window.
    let mut by_partner: HashMap<Identity, Vec<DirectMessage>> = HashMap::new();
    let mut seen = HashSet::new();
    let sent = ctx.db.direct_message().sender_identity().filter(me);
    let received = ctx.db.direct_message().recipient_identity().filter(me);
    for row in sent.chain(received) {
        // A note to self matches both filters.
        if !seen.insert(row.id) {
            continue;
        }
        let partner = if row.sender_identity == me {
            row.recipient_identity
        } else {
            row.sender_identity
        };
        by_partner.entry(partner).or_default().push(row);
    }

    by_partner
        .into_values()
        .flat_map(|thread| newest(thread, |message| (message.sent_at, message.id)))
        .collect()
}

/// Invites for the management UI: moderators see every invite of the spaces
/// they moderate, plain members only their own. Every member used to see every
/// token, which let anyone pass a moderator's invite on and made the
/// ModeratorsOnly policy meaningless (BUG_ANALYSIS A13). Joining uses the
/// `use_invite` reducer with the token, so nobody needs to read this to join.
#[spacetimedb::view(accessor = my_invites, public)]
pub fn my_invites(ctx: &ViewContext) -> Vec<Invite> {
    let me = ctx.sender();
    let moderated = server_ids_with(ctx, MANAGE_INVITES);
    let mut rows = Vec::<Invite>::new();
    for server_id in &my_server_ids(ctx) {
        rows.extend(
            ctx.db
                .invite()
                .server_id()
                .filter(*server_id)
                .filter(|invite| moderated.contains(server_id) || invite.created_by == me),
        );
    }
    rows
}

/// Join requests the caller made, plus requests for spaces they moderate.
#[spacetimedb::view(accessor = my_join_requests, public)]
pub fn my_join_requests(ctx: &ViewContext) -> Vec<JoinRequest> {
    let me = ctx.sender();
    let moderated = server_ids_with(ctx, MANAGE_JOIN_REQUESTS);

    // The caller's own requests.
    let mut rows: Vec<JoinRequest> = ctx.db.join_request().user_identity().filter(me).collect();
    // Requests for spaces the caller moderates (skip their own to avoid dupes).
    for server_id in &moderated {
        for request in ctx.db.join_request().server_id().filter(*server_id) {
            if request.user_identity != me {
                rows.push(request);
            }
        }
    }
    rows
}

/// DM-delivered space invites the caller sent or received.
#[spacetimedb::view(accessor = my_dm_server_invites, public)]
pub fn my_dm_server_invites(ctx: &ViewContext) -> Vec<DmServerInvite> {
    let me = ctx.sender();
    let mut rows: Vec<DmServerInvite> =
        ctx.db.dm_server_invite().by_sender().filter(me).collect();
    rows.extend(ctx.db.dm_server_invite().by_recipient().filter(me));
    rows
}

/// Channels for joined spaces; restricted channels only for members their
/// roles let in (see `permissions::channel_visible`). Section names are carried by these rows too.
#[spacetimedb::view(accessor = my_channels, public)]
pub fn my_channels(ctx: &ViewContext) -> Vec<Channel> {
    let mut rows = Vec::<Channel>::new();
    for server_id in my_server_ids(ctx) {
        let Some(standing) = view_standing(ctx, server_id, ctx.sender()) else {
            continue;
        };
        rows.extend(ctx.db.channel().server_id().filter(server_id).filter(|channel| {
            channel_visible(&standing, channel, &view_channel_allowed_roles(ctx, channel.id))
        }));
    }
    rows
}

/// Voice presence only for channels the caller may see.
#[spacetimedb::view(accessor = my_voice_participants, public)]
pub fn my_voice_participants(ctx: &ViewContext) -> Vec<VoiceParticipant> {
    let mut rows = Vec::<VoiceParticipant>::new();
    for channel in my_channels(ctx) {
        rows.extend(ctx.db.voice_participant().channel_id().filter(channel.id));
    }
    rows.retain(|row| voice_visible(ctx, row.user_identity, "channel", &row.voice_key));
    rows
}

/// The directory of people the caller can actually see — instead of every
/// account on the instance. The union covers everyone the UI can render a name
/// or avatar for: members of shared spaces, friends (pending or accepted),
/// people who requested to join spaces the caller moderates, and DM space-invite
/// counterparties. A missing identity degrades to a truncated id in the UI, not
/// an error, so an over-tight set fails safe.
#[spacetimedb::view(accessor = my_visible_users, public)]
pub fn my_visible_users(ctx: &ViewContext) -> Vec<User> {
    let me = ctx.sender();
    let mut allowed = HashSet::<Identity>::new();
    allowed.insert(me);

    // Members of spaces the caller belongs to.
    let mine = my_server_ids(ctx);
    for server_id in &mine {
        for member in ctx.db.server_member().server_id().filter(*server_id) {
            allowed.insert(member.user_identity);
        }
    }

    // Friends (pending requests render too, so include both directions).
    for friend in ctx.db.friend().user_a().filter(me) {
        allowed.insert(friend.user_b);
    }
    for friend in ctx.db.friend().user_b().filter(me) {
        allowed.insert(friend.user_a);
    }

    // People tied to spaces the caller moderates: join-requesters (not members
    // yet) and banned users (no longer members) — so both lists render names.
    for server_id in &server_ids_with(ctx, MANAGE_JOIN_REQUESTS) {
        for request in ctx.db.join_request().server_id().filter(*server_id) {
            allowed.insert(request.user_identity);
        }
    }
    for server_id in &server_ids_with(ctx, BAN_MEMBERS) {
        for ban in ctx.db.ban().server_id().filter(*server_id) {
            allowed.insert(ban.user_identity);
        }
    }

    // Members of the caller's groups.
    allowed.extend(group_co_members(ctx));

    // DM space-invite counterparties.
    for invite in ctx.db.dm_server_invite().by_sender().filter(me) {
        allowed.insert(invite.recipient_identity);
    }
    for invite in ctx.db.dm_server_invite().by_recipient().filter(me) {
        allowed.insert(invite.sender_identity);
    }

    let mut rows = Vec::<User>::new();
    for identity in allowed {
        if let Some(user) = ctx.db.user().identity().find(identity) {
            rows.push(user);
        }
    }
    rows
}

/// Bans for spaces where the caller can ban — powers the ban-list
/// moderation modal. Non-moderators get an empty set.
#[spacetimedb::view(accessor = my_bans, public)]
pub fn my_bans(ctx: &ViewContext) -> Vec<Ban> {
    let mut rows = Vec::<Ban>::new();
    for server_id in &server_ids_with(ctx, BAN_MEMBERS) {
        rows.extend(ctx.db.ban().server_id().filter(*server_id));
    }
    rows
}

/// The audit log of every space where the caller may view it, newest last. Members get an empty set.
#[spacetimedb::view(accessor = my_space_audit_log, public)]
pub fn my_space_audit_log(ctx: &ViewContext) -> Vec<SpaceAuditEntry> {
    let mut rows = Vec::<SpaceAuditEntry>::new();
    for server_id in &server_ids_with(ctx, VIEW_AUDIT_LOG) {
        rows.extend(ctx.db.space_audit_entry().server_id().filter(*server_id));
    }
    rows
}

/// Roles of every space the caller belongs to.
#[spacetimedb::view(accessor = my_space_roles, public)]
pub fn my_space_roles(ctx: &ViewContext) -> Vec<SpaceRole> {
    my_server_ids(ctx)
        .into_iter()
        .flat_map(|server_id| ctx.db.space_role().server_id().filter(server_id))
        .collect()
}

/// Who holds which role, in every space the caller belongs to.
#[spacetimedb::view(accessor = my_space_member_roles, public)]
pub fn my_space_member_roles(ctx: &ViewContext) -> Vec<SpaceMemberRole> {
    my_server_ids(ctx)
        .into_iter()
        .flat_map(|server_id| ctx.db.space_member_role().server_id().filter(server_id))
        .collect()
}

/// Which roles open which restricted channel, for channels the caller sees.
#[spacetimedb::view(accessor = my_channel_role_access, public)]
pub fn my_channel_role_access(ctx: &ViewContext) -> Vec<ChannelRoleAccess> {
    my_channels(ctx)
        .into_iter()
        .filter(|channel| channel.moderator_only)
        .flat_map(|channel| ctx.db.channel_role_access().channel_id().filter(channel.id))
        .collect()
}

// ─── Group DMs ───────────────────────────────────────────────────────────────

/// Groups the caller is a current member of.
#[spacetimedb::view(accessor = my_groups, public)]
pub fn my_groups(ctx: &ViewContext) -> Vec<GroupConversation> {
    my_group_ids(ctx)
        .into_iter()
        .filter_map(|id| ctx.db.group_conversation().id().find(id))
        .collect()
}

/// Members of the caller's groups.
#[spacetimedb::view(accessor = my_group_members, public)]
pub fn my_group_members(ctx: &ViewContext) -> Vec<GroupMember> {
    my_group_ids(ctx)
        .into_iter()
        .flat_map(|id| ctx.db.group_member().group_id().filter(id))
        .collect()
}

/// The newest `RECENT_MESSAGE_WINDOW` messages of each of the caller's groups.
#[spacetimedb::view(accessor = my_group_messages, public)]
pub fn my_group_messages(ctx: &ViewContext) -> Vec<GroupMessage> {
    let mut rows = Vec::<GroupMessage>::new();
    for group_id in my_group_ids(ctx) {
        let history: Vec<GroupMessage> = ctx.db.group_message().group_id().filter(group_id).collect();
        rows.extend(newest(history, |message| (message.sent_at, message.id)));
    }
    rows
}

/// Call presence in the caller's groups.
#[spacetimedb::view(accessor = my_group_voice_participants, public)]
pub fn my_group_voice_participants(ctx: &ViewContext) -> Vec<GroupVoiceParticipant> {
    my_group_ids(ctx)
        .into_iter()
        .flat_map(|id| ctx.db.group_voice_participant().group_id().filter(id))
        .filter(|row| voice_visible(ctx, row.user_identity, "group", &row.voice_key))
        .collect()
}

// ─── Archive replication views (storage-tiering, plan 2 phase 1) ───────────────
//
// Full-table views gated to the registered archive worker identity. Every
// sensitive base table is private, and private tables are not emitted into the
// generated client bindings at all — so the worker cannot subscribe to them
// directly. These views give the worker (and ONLY the worker) a complete,
// live-maintained copy of each durable table to mirror into PostgreSQL. For any
// other caller they return an empty set, exactly like the `my_*` views do for
// rows outside the caller's scope.
//
// Scope: durable domain data only. The ephemeral runtime tables — presence,
// typing, and voice participants — are intentionally NOT archived: they are
// reconstructed by clients on reconnect, carry no archival value, and (typing
// especially) would generate pathological write churn into the cold store.

/// Singleton-id used by [`crate::schema::ArchiveService`]. Mirrors the constant
/// in `reducers/archive.rs` (kept local to avoid a cross-module pub constant).
const ARCHIVE_SERVICE_ID: u8 = 1;

#[derive(SpacetimeType)]
pub struct ArchiveReplicationStatus {
    pub can_delete: bool,
}

/// A recovering worker may copy rows, but must not prune its backup while a
/// restore is pending. Empty for every identity except the registered worker.
#[spacetimedb::view(accessor = archive_replication_status, public)]
pub fn archive_replication_status(ctx: &ViewContext) -> Option<ArchiveReplicationStatus> {
    if !is_archive_service(ctx) {
        return None;
    }
    Some(ArchiveReplicationStatus {
        // Restore reducers invalidate this state; the normal reference rebuild
        // marks it ready only after the restore quiet period has passed.
        can_delete: ctx.db.storage_reference_state().id().find(1)
            .map(|state| state.ready)
            .unwrap_or(false),
    })
}

/// True if the subscribing identity is the registered archive worker.
fn is_archive_service(ctx: &ViewContext) -> bool {
    ctx.db
        .archive_service()
        .id()
        .find(ARCHIVE_SERVICE_ID)
        .map(|row| row.service_identity == ctx.sender())
        .unwrap_or(false)
}

/// An unbounded range over a btree-indexed column — i.e. "every row". View
/// handles are read-only and deliberately do NOT implement `Table`, so `iter()`
/// is unavailable; a full scan is expressed as an unbounded index range instead.
/// Every row is present in every btree index, so this returns the whole table.
fn all<T>() -> (Bound<T>, Bound<T>) {
    (Bound::Unbounded, Bound::Unbounded)
}

/// Claims acquired by `claim_unreferenced_storage`. The synthetic sentinel
/// proves both authorization and reference readiness before core-api trusts an
/// empty result.
#[spacetimedb::view(accessor = storage_deletion_claims_for_cleanup, public)]
pub fn storage_deletion_claims_for_cleanup(ctx: &ViewContext) -> Vec<StorageDeletionClaim> {
    let issuer = ctx.db.system_settings().id().find(1u8).and_then(|s| s.trusted_issuer);
    let is_admin = is_control_plane(issuer.as_deref(), ctx.sender())
        || ctx
            .db
            .user()
            .identity()
            .find(ctx.sender())
            .is_some_and(|user| user.is_admin && !user.suspended);
    let references_ready = ctx
        .db
        .storage_reference_state()
        .id()
        .find(1u8)
        .map(|state| state.ready)
        .unwrap_or(false);
    if !is_admin || !references_ready {
        return Vec::new();
    }
    let Some(batch) = ctx
        .db
        .storage_cleanup_batch()
        .requester()
        .find(ctx.sender())
    else {
        return Vec::new();
    };
    let mut rows = vec![StorageDeletionClaim {
        storage_key: "__letschat_cleanup_authorized__".into(),
        claimed_at: Timestamp::UNIX_EPOCH,
        batch_id: batch.batch_id.clone(),
    }];
    rows.extend(
        ctx.db
            .storage_deletion_claim()
            .by_batch_id()
            .filter(&batch.batch_id),
    );
    rows
}

#[spacetimedb::view(accessor = archive_users, public)]
pub fn archive_users(ctx: &ViewContext) -> Vec<User> {
    if !is_archive_service(ctx) {
        return Vec::new();
    }
    ctx.db.user().created_at().filter(all::<Timestamp>()).collect()
}

#[spacetimedb::view(accessor = archive_servers, public)]
pub fn archive_servers(ctx: &ViewContext) -> Vec<Server> {
    if !is_archive_service(ctx) {
        return Vec::new();
    }
    ctx.db.server().is_discoverable().filter(all::<bool>()).collect()
}

#[spacetimedb::view(accessor = archive_server_members, public)]
pub fn archive_server_members(ctx: &ViewContext) -> Vec<ServerMember> {
    if !is_archive_service(ctx) {
        return Vec::new();
    }
    ctx.db.server_member().server_id().filter(all::<u64>()).collect()
}

#[spacetimedb::view(accessor = archive_bans, public)]
pub fn archive_bans(ctx: &ViewContext) -> Vec<Ban> {
    if !is_archive_service(ctx) {
        return Vec::new();
    }
    ctx.db.ban().server_id().filter(all::<u64>()).collect()
}

#[spacetimedb::view(accessor = archive_join_requests, public)]
pub fn archive_join_requests(ctx: &ViewContext) -> Vec<JoinRequest> {
    if !is_archive_service(ctx) {
        return Vec::new();
    }
    ctx.db.join_request().server_id().filter(all::<u64>()).collect()
}

#[spacetimedb::view(accessor = archive_invites, public)]
pub fn archive_invites(ctx: &ViewContext) -> Vec<Invite> {
    if !is_archive_service(ctx) {
        return Vec::new();
    }
    ctx.db.invite().server_id().filter(all::<u64>()).collect()
}

#[spacetimedb::view(accessor = archive_dm_server_invites, public)]
pub fn archive_dm_server_invites(ctx: &ViewContext) -> Vec<DmServerInvite> {
    if !is_archive_service(ctx) {
        return Vec::new();
    }
    ctx.db.dm_server_invite().by_sender().filter(all::<Identity>()).collect()
}

#[spacetimedb::view(accessor = archive_channels, public)]
pub fn archive_channels(ctx: &ViewContext) -> Vec<Channel> {
    if !is_archive_service(ctx) {
        return Vec::new();
    }
    ctx.db.channel().server_id().filter(all::<u64>()).collect()
}

#[spacetimedb::view(accessor = archive_messages, public)]
pub fn archive_messages(ctx: &ViewContext) -> Vec<Message> {
    if !is_archive_service(ctx) {
        return Vec::new();
    }
    ctx.db.message().channel_id().filter(all::<u64>()).collect()
}

#[spacetimedb::view(accessor = archive_direct_messages, public)]
pub fn archive_direct_messages(ctx: &ViewContext) -> Vec<DirectMessage> {
    if !is_archive_service(ctx) {
        return Vec::new();
    }
    ctx.db.direct_message().sender_identity().filter(all::<Identity>()).collect()
}

#[spacetimedb::view(accessor = archive_friends, public)]
pub fn archive_friends(ctx: &ViewContext) -> Vec<Friend> {
    if !is_archive_service(ctx) {
        return Vec::new();
    }
    ctx.db.friend().user_a().filter(all::<Identity>()).collect()
}

#[spacetimedb::view(accessor = archive_blocks, public)]
pub fn archive_blocks(ctx: &ViewContext) -> Vec<Block> {
    if !is_archive_service(ctx) {
        return Vec::new();
    }
    ctx.db.block().blocker().filter(all::<Identity>()).collect()
}

#[spacetimedb::view(accessor = archive_read_states, public)]
pub fn archive_read_states(ctx: &ViewContext) -> Vec<ReadState> {
    if !is_archive_service(ctx) {
        return Vec::new();
    }
    ctx.db.read_state().updated_at().filter(all::<Timestamp>()).collect()
}

#[spacetimedb::view(accessor = archive_pinned_messages, public)]
pub fn archive_pinned_messages(ctx: &ViewContext) -> Vec<PinnedMessage> {
    if !is_archive_service(ctx) {
        return Vec::new();
    }
    ctx.db.pinned_message().channel_id().filter(all::<u64>()).collect()
}

#[spacetimedb::view(accessor = archive_group_conversations, public)]
pub fn archive_group_conversations(ctx: &ViewContext) -> Vec<GroupConversation> {
    if !is_archive_service(ctx) {
        return Vec::new();
    }
    ctx.db.group_conversation().created_at().filter(all::<Timestamp>()).collect()
}

#[spacetimedb::view(accessor = archive_group_members, public)]
pub fn archive_group_members(ctx: &ViewContext) -> Vec<GroupMember> {
    if !is_archive_service(ctx) {
        return Vec::new();
    }
    ctx.db.group_member().group_id().filter(all::<u64>()).collect()
}

#[spacetimedb::view(accessor = archive_group_messages, public)]
pub fn archive_group_messages(ctx: &ViewContext) -> Vec<GroupMessage> {
    if !is_archive_service(ctx) {
        return Vec::new();
    }
    ctx.db.group_message().group_id().filter(all::<u64>()).collect()
}

#[spacetimedb::view(accessor = archive_space_roles, public)]
pub fn archive_space_roles(ctx: &ViewContext) -> Vec<SpaceRole> {
    if !is_archive_service(ctx) {
        return Vec::new();
    }
    ctx.db.space_role().server_id().filter(all::<u64>()).collect()
}

#[spacetimedb::view(accessor = archive_space_member_roles, public)]
pub fn archive_space_member_roles(ctx: &ViewContext) -> Vec<SpaceMemberRole> {
    if !is_archive_service(ctx) {
        return Vec::new();
    }
    ctx.db.space_member_role().server_id().filter(all::<u64>()).collect()
}

#[spacetimedb::view(accessor = archive_channel_role_access, public)]
pub fn archive_channel_role_access(ctx: &ViewContext) -> Vec<ChannelRoleAccess> {
    if !is_archive_service(ctx) {
        return Vec::new();
    }
    ctx.db.channel_role_access().server_id().filter(all::<u64>()).collect()
}
