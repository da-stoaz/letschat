//! Managing a space's roles, who holds them, and which channels they open.
//! The rules themselves live in `permissions.rs`.

use spacetimedb::{Identity, ReducerContext, Table};

use crate::helpers::{assert_or_err, audit, find_channel, next_id, require_account, require_system_admin};
use crate::permissions::*;
use crate::limits::{rate_limit, Bucket};
use crate::schema::*;

fn find_role(ctx: &ReducerContext, role_id: u64) -> Result<SpaceRole, String> {
    ctx.db.space_role().id().find(role_id).ok_or_else(|| "role not found".to_string())
}

/// The caller may manage roles and `role` sits below their highest role.
fn require_manages(ctx: &ReducerContext, role: &SpaceRole) -> Result<Standing, String> {
    let actor = require_permission(ctx, role.server_id, MANAGE_ROLES)?;
    assert_or_err(
        actor.is_owner || role.position < actor.top,
        "you can only manage roles below your highest role",
    )?;
    Ok(actor)
}

/// Nobody hands out a permission they don't hold themselves.
fn require_grantable(actor: &Standing, added: u64) -> Result<(), String> {
    assert_or_err(actor.has(added), "you can't grant a permission you don't have")
}

fn normalize_color(color: Option<String>) -> Option<String> {
    color.map(|c| c.trim().to_lowercase()).filter(|c| !c.is_empty())
}

/// Gives (`held`) or takes `role` from `target`. Shared with the pre-roles
/// `set_member_role`.
pub(crate) fn assign_role(ctx: &ReducerContext, role: &SpaceRole, target: Identity, held: bool) -> Result<(), String> {
    let actor = require_manages(ctx, role)?;
    let target_standing = standing(ctx, role.server_id, target).ok_or_else(|| "target is not a member".to_string())?;
    assert_or_err(
        target == ctx.sender() || actor.outranks(&target_standing),
        "you can only change the roles of members below your highest role",
    )?;
    if set_assignment(ctx, role, target, held) {
        let action = if held { "member.role_add" } else { "member.role_remove" };
        audit(ctx, role.server_id, action, Some(target), Some(role.name.clone()));
    }
    Ok(())
}

/// A new role starts at the bottom, below every existing role.
#[spacetimedb::reducer]
pub fn create_space_role(
    ctx: &ReducerContext,
    server_id: u64,
    name: String,
    color: Option<String>,
    permissions: u64,
) -> Result<(), String> {
    require_account(ctx)?;
    rate_limit(ctx, Bucket::Create)?;
    let actor = require_permission(ctx, server_id, MANAGE_ROLES)?;
    let name = name.trim().to_string();
    let color = normalize_color(color);
    assert_valid_role_fields(&name, color.as_deref(), permissions)?;
    require_grantable(&actor, permissions)?;

    let existing: Vec<SpaceRole> = ctx.db.space_role().server_id().filter(server_id).collect();
    assert_or_err(existing.len() < MAX_ROLES_PER_SPACE, "a space can have at most 50 roles")?;
    for mut role in existing {
        role.position += 1;
        ctx.db.space_role().id().update(role);
    }
    ctx.db.space_role().insert(SpaceRole {
        id: next_id!(ctx, space_role, id),
        server_id,
        name: name.clone(),
        color,
        permissions,
        position: 1,
        legacy_moderator: false,
        created_at: ctx.timestamp,
    });
    audit(ctx, server_id, "role.create", None, Some(name));
    Ok(())
}

#[spacetimedb::reducer]
pub fn update_space_role(
    ctx: &ReducerContext,
    role_id: u64,
    name: String,
    color: Option<String>,
    permissions: u64,
) -> Result<(), String> {
    require_account(ctx)?;
    let mut role = find_role(ctx, role_id)?;
    let actor = require_manages(ctx, &role)?;
    let name = name.trim().to_string();
    let color = normalize_color(color);
    assert_valid_role_fields(&name, color.as_deref(), permissions)?;
    require_grantable(&actor, permissions & !role.permissions)?;

    role.name = name.clone();
    role.color = color;
    role.permissions = permissions;
    let server_id = role.server_id;
    ctx.db.space_role().id().update(role);
    audit(ctx, server_id, "role.update", None, Some(name));
    Ok(())
}

/// The Moderator role stays: it is what older clients mean by "moderator".
#[spacetimedb::reducer]
pub fn delete_space_role(ctx: &ReducerContext, role_id: u64) -> Result<(), String> {
    require_account(ctx)?;
    let role = find_role(ctx, role_id)?;
    require_manages(ctx, &role)?;
    assert_or_err(!role.legacy_moderator, "the Moderator role can be edited but not deleted")?;

    for row in ctx.db.space_member_role().role_id().filter(role_id).collect::<Vec<_>>() {
        ctx.db.space_member_role().assignment_key().delete(&row.assignment_key);
    }
    for row in ctx.db.channel_role_access().role_id().filter(role_id).collect::<Vec<_>>() {
        ctx.db.channel_role_access().access_key().delete(&row.access_key);
    }
    ctx.db.space_role().id().delete(role_id);
    audit(ctx, role.server_id, "role.delete", None, Some(role.name));
    Ok(())
}

/// Swaps a role with its neighbour above (`direction = 1`) or below (`-1`).
/// Both must sit below the caller's highest role.
#[spacetimedb::reducer]
pub fn move_space_role(ctx: &ReducerContext, role_id: u64, direction: i32) -> Result<(), String> {
    require_account(ctx)?;
    assert_or_err(direction == -1 || direction == 1, "direction must be either -1 or 1")?;
    let mut role = find_role(ctx, role_id)?;
    let actor = require_manages(ctx, &role)?;

    let neighbour = ctx
        .db
        .space_role()
        .server_id()
        .filter(role.server_id)
        .filter(|other| if direction > 0 { other.position > role.position } else { other.position < role.position })
        .min_by_key(|other| other.position.abs_diff(role.position));
    let Some(mut neighbour) = neighbour else {
        return Ok(());
    };
    assert_or_err(
        actor.is_owner || neighbour.position < actor.top,
        "you can only move roles below your highest role",
    )?;

    std::mem::swap(&mut role.position, &mut neighbour.position);
    let (server_id, name) = (role.server_id, role.name.clone());
    ctx.db.space_role().id().update(role);
    ctx.db.space_role().id().update(neighbour);
    audit(ctx, server_id, "role.move", None, Some(name));
    Ok(())
}

#[spacetimedb::reducer]
pub fn set_member_space_role(
    ctx: &ReducerContext,
    target_identity: Identity,
    role_id: u64,
    held: bool,
) -> Result<(), String> {
    require_account(ctx)?;
    let role = find_role(ctx, role_id)?;
    assign_role(ctx, &role, target_identity, held)
}

/// Restricts a channel to `role_ids`, or opens it to every member with `None`.
#[spacetimedb::reducer]
pub fn set_channel_access(ctx: &ReducerContext, channel_id: u64, role_ids: Option<Vec<u64>>) -> Result<(), String> {
    require_account(ctx)?;
    let mut channel = find_channel(ctx, channel_id)?;
    require_permission(ctx, channel.server_id, MANAGE_CHANNELS)?;
    if let Some(ids) = role_ids.as_ref() {
        assert_or_err(ids.len() <= MAX_ROLES_PER_SPACE, "too many roles")?;
        for id in ids {
            let role = find_role(ctx, *id)?;
            assert_or_err(role.server_id == channel.server_id, "role belongs to another space")?;
        }
    }
    let mut ids = role_ids;
    if let Some(list) = ids.as_mut() {
        list.sort_unstable();
        list.dedup();
    }
    set_channel_restriction(ctx, &mut channel, ids.as_deref());
    let (server_id, name) = (channel.server_id, channel.name.clone());
    ctx.db.channel().id().update(channel);
    audit(ctx, server_id, "channel.access", None, Some(name));
    Ok(())
}

/// Moves every space from the three fixed roles onto role rows (see
/// `migrate_space`). core-api calls it on start; it is idempotent.
#[spacetimedb::reducer]
pub fn migrate_space_roles(ctx: &ReducerContext) -> Result<(), String> {
    require_system_admin(ctx)?;
    let server_ids: Vec<u64> = ctx.db.server().iter().map(|server| server.id).collect();
    let spaces = server_ids.len();
    for server_id in server_ids {
        migrate_space(ctx, server_id);
    }
    crate::helpers::log_admin_action(ctx, "migrate_space_roles", &format!("spaces={spaces}"));
    Ok(())
}
