use spacetimedb::{Identity, ReducerContext, Table, TimeDuration};

use crate::helpers::{
    assert_or_err, audit, ban_key, member_key, remove_member_traces, remove_voice_presence, require_account,
};
use crate::permissions::{
    ensure_moderator_role, require_owner, require_permission, require_permission_over, set_assignment,
    BAN_MEMBERS, KICK_MEMBERS, TIMEOUT_MEMBERS,
};
use crate::schema::*;

/// Shared gate for the reducers that remove someone else from a space.
///
/// Nobody may target themselves (BUG_ANALYSIS B2): an owner doing that deletes
/// their own membership and can never administer the space again. Beyond
/// that, the caller needs `permission` and must outrank the target, so a
/// moderator cannot remove another moderator and nobody can remove the owner.
fn require_can_remove_member(
    ctx: &ReducerContext,
    server_id: u64,
    target_identity: Identity,
    action: &str,
    permission: u64,
) -> Result<(), String> {
    assert_or_err(
        target_identity != ctx.sender(),
        &format!("cannot {action} yourself; leave the space instead"),
    )?;
    require_permission_over(ctx, server_id, target_identity, permission)?;
    Ok(())
}

#[spacetimedb::reducer]
pub fn kick_member(
    ctx: &ReducerContext,
    server_id: u64,
    target_identity: Identity,
) -> Result<(), String> {
    require_account(ctx)?;
    require_can_remove_member(ctx, server_id, target_identity, "kick", KICK_MEMBERS)?;

    ctx.db
        .server_member()
        .member_key()
        .delete(member_key(server_id, target_identity));
    remove_member_traces(ctx, server_id, target_identity);

    audit(ctx, server_id, "member.kick", Some(target_identity), None);
    Ok(())
}

#[spacetimedb::reducer]
pub fn ban_member(
    ctx: &ReducerContext,
    server_id: u64,
    target_identity: Identity,
    reason: Option<String>,
) -> Result<(), String> {
    require_account(ctx)?;
    require_can_remove_member(ctx, server_id, target_identity, "ban", BAN_MEMBERS)?;
    let audit_reason = reason.clone();

    let key = ban_key(server_id, target_identity);
    if ctx.db.ban().ban_key().find(&key).is_none() {
        ctx.db.ban().insert(Ban {
            ban_key: key,
            server_id,
            user_identity: target_identity,
            banned_by: ctx.sender(),
            reason,
            banned_at: ctx.timestamp,
        });
    }

    ctx.db
        .server_member()
        .member_key()
        .delete(member_key(server_id, target_identity));
    // kick_member always did this; a banned user stayed a visible voice
    // participant holding a slot until they disconnected (BUG_ANALYSIS B11).
    remove_member_traces(ctx, server_id, target_identity);

    audit(ctx, server_id, "member.ban", Some(target_identity), audit_reason);
    Ok(())
}

#[spacetimedb::reducer]
pub fn unban_member(
    ctx: &ReducerContext,
    server_id: u64,
    target_identity: Identity,
) -> Result<(), String> {
    require_account(ctx)?;
    require_permission(ctx, server_id, BAN_MEMBERS)?;
    ctx.db
        .ban()
        .ban_key()
        .delete(ban_key(server_id, target_identity));
    audit(ctx, server_id, "member.unban", Some(target_identity), None);
    Ok(())
}

#[spacetimedb::reducer]
pub fn timeout_member(
    ctx: &ReducerContext,
    server_id: u64,
    target_identity: Identity,
    duration_seconds: u64,
) -> Result<(), String> {
    require_account(ctx)?;
    require_permission_over(ctx, server_id, target_identity, TIMEOUT_MEMBERS)?;

    assert_or_err(
        duration_seconds > 0 && duration_seconds <= 60 * 60 * 24 * 28,
        "timeout must be 1s–28d",
    )?;

    let mut member_row = ctx
        .db
        .server_member()
        .member_key()
        .find(member_key(server_id, target_identity))
        .ok_or_else(|| "target is not a member".to_string())?;

    member_row.timeout_until =
        Some(ctx.timestamp + TimeDuration::from_micros((duration_seconds as i64) * 1_000_000));
    ctx.db.server_member().member_key().update(member_row);
    remove_voice_presence(ctx, server_id, target_identity);
    audit(ctx, server_id, "member.timeout", Some(target_identity), Some(duration_seconds.to_string()));
    Ok(())
}

#[spacetimedb::reducer]
pub fn remove_timeout(
    ctx: &ReducerContext,
    server_id: u64,
    target_identity: Identity,
) -> Result<(), String> {
    require_account(ctx)?;
    require_permission_over(ctx, server_id, target_identity, TIMEOUT_MEMBERS)?;

    let mut member_row = ctx
        .db
        .server_member()
        .member_key()
        .find(member_key(server_id, target_identity))
        .ok_or_else(|| "target is not a member".to_string())?;

    member_row.timeout_until = None;
    ctx.db.server_member().member_key().update(member_row);
    audit(ctx, server_id, "member.timeout_remove", Some(target_identity), None);
    Ok(())
}

/// The pre-roles way to make someone a moderator or a plain member: gives or
/// takes the space's Moderator role. Kept for older clients.
#[spacetimedb::reducer]
pub fn set_member_role(
    ctx: &ReducerContext,
    server_id: u64,
    target_identity: Identity,
    new_role: Role,
) -> Result<(), String> {
    require_account(ctx)?;
    assert_or_err(
        new_role != Role::Owner,
        "use transfer_ownership for owner role",
    )?;
    // Giving the owner the Moderator role would be harmless now, but this
    // reducer used to demote, and callers rely on it refusing (BUG_ANALYSIS B10).
    let target = ctx
        .db
        .server_member()
        .member_key()
        .find(member_key(server_id, target_identity))
        .ok_or_else(|| "target is not a member".to_string())?;
    assert_or_err(target.role != Role::Owner, "use transfer_ownership to hand over the owner role")?;
    let role = ensure_moderator_role(ctx, server_id);
    super::roles::assign_role(ctx, &role, target_identity, new_role == Role::Moderator)
}

#[spacetimedb::reducer]
pub fn transfer_ownership(
    ctx: &ReducerContext,
    server_id: u64,
    target_identity: Identity,
) -> Result<(), String> {
    require_account(ctx)?;
    require_owner(ctx, server_id)?;

    // Transferring to yourself locks you out permanently (BUG_ANALYSIS B1). The
    // two updates below are then the same row: it is set to Owner, re-read, and
    // set to Moderator — the second write wins. `Server.owner_identity` still
    // names the caller, but `require_owner` only reads `ServerMember.role`, so
    // every owner-gated reducer (including this one) refuses them from then on.
    // Worse, being a Moderator now passes the `leave_server` owner check, so the
    // ex-owner can walk out and orphan the space for good.
    assert_or_err(
        target_identity != ctx.sender(),
        "you already own this space",
    )?;

    let mut target_row = ctx
        .db
        .server_member()
        .member_key()
        .find(member_key(server_id, target_identity))
        .ok_or_else(|| "target is not a member".to_string())?;
    target_row.role = Role::Owner;
    ctx.db.server_member().member_key().update(target_row);

    let mut caller_row = ctx
        .db
        .server_member()
        .member_key()
        .find(member_key(server_id, ctx.sender()))
        .ok_or_else(|| "caller member row missing".to_string())?;
    caller_row.role = Role::Moderator;
    ctx.db.server_member().member_key().update(caller_row);
    // The former owner keeps moderating, through the role that grants it.
    let moderator = ensure_moderator_role(ctx, server_id);
    set_assignment(ctx, &moderator, ctx.sender(), true);

    let mut server_row = ctx
        .db
        .server()
        .id()
        .find(server_id)
        .ok_or_else(|| "server not found".to_string())?;
    server_row.owner_identity = target_identity;
    ctx.db.server().id().update(server_row);

    audit(ctx, server_id, "space.transfer_ownership", Some(target_identity), None);
    Ok(())
}
