use spacetimedb::{log, ReducerContext, Table};

use crate::helpers::{
    actor_label, assert_or_err, audit, has_member_role, is_banned, is_system_admin, member_key, next_id,
    remove_member_traces, require_account, require_member_role, require_system_admin,
};
use crate::permissions::{ensure_moderator_role, remove_space_roles, require_owner, require_permission, MANAGE_SPACE};
use crate::limits::{rate_limit, Bucket};
use crate::schema::*;
use crate::storage_refs::{icon_owner_key, remove_references, sync_icon_reference};

use super::channels::delete_channel_with_dependencies;

/// Anti-spam cap: how many spaces one owner may list on Discover at once.
const MAX_DISCOVERABLE_PER_OWNER: usize = 10;

#[spacetimedb::reducer]
pub fn create_server(ctx: &ReducerContext, name: String) -> Result<(), String> {
    require_account(ctx)?;
    rate_limit(ctx, Bucket::Create)?;
    assert_or_err(
        (2..=100).contains(&name.len()),
        "server name must be 2-100 chars",
    )?;

    // Instance-wide policy gate. The `SystemSettings` row is seeded by the
    // `init` lifecycle reducer; defaults to `Anyone` so the existing
    // behaviour is preserved until an operator flips it to `AdminsOnly`.
    let policy = ctx
        .db
        .system_settings()
        .id()
        .find(1u8)
        .map(|s| s.space_create_policy)
        .unwrap_or(SpaceCreatePolicy::Anyone);
    if matches!(policy, SpaceCreatePolicy::AdminsOnly) {
        assert_or_err(
            is_system_admin(ctx, ctx.sender()),
            "only instance admins can create spaces under the current policy",
        )?;
    }

    let server_row = ctx.db.server().insert(Server {
        id: next_id!(ctx, server, id),
        name,
        owner_identity: ctx.sender(),
        invite_policy: InvitePolicy::ModeratorsOnly,
        icon_url: None,
        created_at: ctx.timestamp,
        is_discoverable: false,
        description: None,
        tags: None,
    });

    let server_id = server_row.id;

    ctx.db.server_member().insert(ServerMember {
        member_key: member_key(server_id, ctx.sender()),
        server_id,
        user_identity: ctx.sender(),
        role: Role::Owner,
        joined_at: ctx.timestamp,
        timeout_until: None,
    });

    ctx.db.channel().insert(Channel {
        id: next_id!(ctx, channel, id),
        server_id,
        name: "general".to_string(),
        kind: ChannelKind::Text,
        position: 0,
        section: None,
        moderator_only: false,
    });

    ctx.db.channel().insert(Channel {
        id: next_id!(ctx, channel, id),
        server_id,
        name: "General".to_string(),
        kind: ChannelKind::Voice,
        position: 0,
        section: None,
        moderator_only: false,
    });

    ensure_moderator_role(ctx, server_id);
    audit(ctx, server_id, "space.create", None, None);
    Ok(())
}

#[spacetimedb::reducer]
pub fn rename_server(ctx: &ReducerContext, server_id: u64, new_name: String) -> Result<(), String> {
    require_account(ctx)?;
    assert_or_err(
        (2..=100).contains(&new_name.len()),
        "server name must be 2-100 chars",
    )?;
    require_permission(ctx, server_id, MANAGE_SPACE)?;

    let mut server_row = ctx
        .db
        .server()
        .id()
        .find(server_id)
        .ok_or_else(|| "server not found".to_string())?;
    server_row.name = new_name.clone();
    ctx.db.server().id().update(server_row);
    audit(ctx, server_id, "space.rename", None, Some(new_name));
    Ok(())
}

#[spacetimedb::reducer]
pub fn set_server_invite_policy(
    ctx: &ReducerContext,
    server_id: u64,
    invite_policy: InvitePolicy,
) -> Result<(), String> {
    require_account(ctx)?;
    require_permission(ctx, server_id, MANAGE_SPACE)?;

    let mut server_row = ctx
        .db
        .server()
        .id()
        .find(server_id)
        .ok_or_else(|| "server not found".to_string())?;
    let policy_name = match invite_policy {
        InvitePolicy::Everyone => "everyone",
        InvitePolicy::ModeratorsOnly => "moderators",
    };
    server_row.invite_policy = invite_policy;
    ctx.db.server().id().update(server_row);
    audit(ctx, server_id, "space.invite_policy", None, Some(policy_name.to_string()));
    Ok(())
}

/// Owner-only: toggle a space's discoverability and set its blurb. The
/// description is trimmed and capped at 280 chars; an empty/whitespace blurb is
/// stored as `None`.
#[spacetimedb::reducer]
pub fn set_server_discovery(
    ctx: &ReducerContext,
    server_id: u64,
    is_discoverable: bool,
    description: Option<String>,
) -> Result<(), String> {
    require_account(ctx)?;
    require_permission(ctx, server_id, MANAGE_SPACE)?;

    let normalized_description = description
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    if let Some(desc) = normalized_description.as_ref() {
        assert_or_err(
            desc.chars().count() <= 280,
            "description must be at most 280 chars",
        )?;
    }
    // Anti-spam: cap how many spaces a single owner can list on Discover.
    if is_discoverable {
        let owner = ctx.sender();
        let already_listed = ctx
            .db
            .server()
            .iter()
            .filter(|s| s.owner_identity == owner && s.is_discoverable && s.id != server_id)
            .count();
        assert_or_err(
            already_listed < MAX_DISCOVERABLE_PER_OWNER,
            "you have reached the limit of discoverable spaces for one owner",
        )?;
    }

    let mut server_row = ctx
        .db
        .server()
        .id()
        .find(server_id)
        .ok_or_else(|| "server not found".to_string())?;
    server_row.is_discoverable = is_discoverable;
    server_row.description = normalized_description;
    ctx.db.server().id().update(server_row);
    audit(ctx, server_id, "space.discovery", None, Some(if is_discoverable { "listed" } else { "unlisted" }.to_string()));
    Ok(())
}

/// Owner-only: set a space's topic tags (≤5, each lowercased and ≤24 chars,
/// de-duplicated). Used to filter the Discover surface.
#[spacetimedb::reducer]
pub fn set_server_tags(
    ctx: &ReducerContext,
    server_id: u64,
    tags: Vec<String>,
) -> Result<(), String> {
    require_account(ctx)?;
    require_permission(ctx, server_id, MANAGE_SPACE)?;

    let mut normalized: Vec<String> = Vec::new();
    for raw in tags {
        let tag = raw.trim().to_lowercase();
        if tag.is_empty() {
            continue;
        }
        assert_or_err(
            tag.chars().count() <= 24,
            "each tag must be at most 24 characters",
        )?;
        if !normalized.contains(&tag) {
            normalized.push(tag);
        }
    }
    assert_or_err(normalized.len() <= 5, "a space can have at most 5 tags")?;

    let mut server_row = ctx
        .db
        .server()
        .id()
        .find(server_id)
        .ok_or_else(|| "server not found".to_string())?;
    let tag_list = normalized.join(", ");
    server_row.tags = if normalized.is_empty() { None } else { Some(normalized) };
    ctx.db.server().id().update(server_row);
    audit(ctx, server_id, "space.tags", None, Some(tag_list));
    Ok(())
}

/// Instance-admin moderation: force a space off the Discover surface without
/// owning it. Admin-gated; only clears `is_discoverable` (leaves the space and
/// its membership untouched). The owner can re-list it later.
#[spacetimedb::reducer]
pub fn admin_unlist_server(ctx: &ReducerContext, server_id: u64) -> Result<(), String> {
    require_system_admin(ctx)?;

    let mut server_row = ctx
        .db
        .server()
        .id()
        .find(server_id)
        .ok_or_else(|| "server not found".to_string())?;
    if server_row.is_discoverable {
        server_row.is_discoverable = false;
        ctx.db.server().id().update(server_row);
        audit(ctx, server_id, "space.unlist_by_admin", None, None);
    }
    Ok(())
}

/// One-click join for a space surfaced on Discover. Only valid for a space that
/// is discoverable AND has an `Everyone` invite policy; `ModeratorsOnly` spaces
/// must still be invited (the client shows a stub for those). Rejects callers
/// who are already members or are banned.
#[spacetimedb::reducer]
pub fn join_discoverable_server(ctx: &ReducerContext, server_id: u64) -> Result<(), String> {
    require_account(ctx)?;
    rate_limit(ctx, Bucket::Contact)?;
    let caller = ctx.sender();

    let server_row = ctx
        .db
        .server()
        .id()
        .find(server_id)
        .ok_or_else(|| "server not found".to_string())?;

    assert_or_err(server_row.is_discoverable, "this space is not discoverable")?;
    assert_or_err(
        matches!(server_row.invite_policy, InvitePolicy::Everyone),
        "this space requires an invite from a moderator",
    )?;
    assert_or_err(
        has_member_role(ctx, server_id, caller).is_none(),
        "you are already a member of this space",
    )?;
    assert_or_err(
        !is_banned(ctx, server_id, caller),
        "you are banned from this space",
    )?;

    ctx.db.server_member().insert(ServerMember {
        member_key: member_key(server_id, caller),
        server_id,
        user_identity: caller,
        role: Role::Member,
        joined_at: ctx.timestamp,
        timeout_until: None,
    });

    Ok(())
}

#[spacetimedb::reducer]
pub fn set_server_icon(
    ctx: &ReducerContext,
    server_id: u64,
    icon_url: Option<String>,
) -> Result<(), String> {
    require_account(ctx)?;
    require_permission(ctx, server_id, MANAGE_SPACE)?;

    let normalized_icon_url = icon_url
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());

    if let Some(url) = normalized_icon_url.as_ref() {
        assert_or_err(
            url.len() <= 2048,
            "server icon url must be at most 2048 chars",
        )?;
    }

    let mut server_row = ctx
        .db
        .server()
        .id()
        .find(server_id)
        .ok_or_else(|| "server not found".to_string())?;
    let uploader = ctx
        .db
        .user()
        .identity()
        .find(ctx.sender())
        .ok_or_else(|| "user not found".to_string())?
        .username;
    // Like update_profile: only a change is validated, so re-saving an icon set
    // before scoped keys existed (or by a previous owner) never fails.
    if normalized_icon_url != server_row.icon_url {
        sync_icon_reference(ctx, server_id, &uploader, normalized_icon_url.as_deref())?;
    }
    server_row.icon_url = normalized_icon_url;
    ctx.db.server().id().update(server_row);
    audit(ctx, server_id, "space.icon", None, None);
    Ok(())
}

#[spacetimedb::reducer]
pub fn delete_server(ctx: &ReducerContext, server_id: u64) -> Result<(), String> {
    require_account(ctx)?;
    require_owner(ctx, server_id)?;

    let channel_ids: Vec<u64> = ctx
        .db
        .channel()
        .server_id()
        .filter(server_id)
        .map(|c| c.id)
        .collect();

    let members: Vec<ServerMember> = ctx
        .db
        .server_member()
        .server_id()
        .filter(server_id)
        .collect();
    for member in members {
        ctx.db
            .server_member()
            .member_key()
            .delete(&member.member_key);
    }

    let bans: Vec<Ban> = ctx.db.ban().server_id().filter(server_id).collect();
    for ban_row in bans {
        ctx.db.ban().ban_key().delete(&ban_row.ban_key);
    }

    let invites: Vec<Invite> = ctx.db.invite().server_id().filter(server_id).collect();
    for invite_row in invites {
        ctx.db.invite().token().delete(&invite_row.token);
    }

    let join_requests: Vec<JoinRequest> = ctx
        .db
        .join_request()
        .server_id()
        .filter(server_id)
        .collect();
    for request in join_requests {
        ctx.db
            .join_request()
            .request_key()
            .delete(&request.request_key);
    }

    for channel_id in channel_ids {
        delete_channel_with_dependencies(ctx, channel_id);
    }

    // No server_id index on this table; a space is deleted rarely enough.
    let dm_invites: Vec<u64> = ctx
        .db
        .dm_server_invite()
        .iter()
        .filter(|invite| invite.server_id == server_id)
        .map(|invite| invite.id)
        .collect();
    for id in dm_invites {
        ctx.db.dm_server_invite().id().delete(id);
    }

    remove_space_roles(ctx, server_id);
    let audit_ids: Vec<u64> = ctx
        .db
        .space_audit_entry()
        .server_id()
        .filter(server_id)
        .map(|row| row.id)
        .collect();
    for id in audit_ids {
        ctx.db.space_audit_entry().id().delete(id);
    }
    // The space's own log goes with it; the operator log keeps the deletion.
    log::info!("audit space={server_id} action=space.delete actor={}", actor_label(ctx));

    remove_references(ctx, &icon_owner_key(server_id));
    ctx.db.server().id().delete(server_id);
    Ok(())
}

#[spacetimedb::reducer]
pub fn leave_server(ctx: &ReducerContext, server_id: u64) -> Result<(), String> {
    require_account(ctx)?;
    let role = require_member_role(ctx, server_id, ctx.sender())?;
    assert_or_err(
        role != Role::Owner,
        "owner must transfer ownership before leaving",
    )?;

    ctx.db
        .server_member()
        .member_key()
        .delete(member_key(server_id, ctx.sender()));
    remove_member_traces(ctx, server_id, ctx.sender());

    Ok(())
}
