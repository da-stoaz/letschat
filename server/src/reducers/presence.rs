use spacetimedb::{Identity, ReducerContext, Table};

use crate::helpers::{
    assert_or_err, find_channel, find_friend_row, require_account,
};
use crate::reducers::groups::is_group_member;
use crate::permissions::require_channel_access;
use crate::schema::*;

fn parse_channel_scope(scope_key: &str) -> Option<u64> {
    let raw = scope_key.strip_prefix("channel:")?;
    raw.parse::<u64>().ok()
}

fn parse_dm_scope(scope_key: &str) -> Option<(Identity, Identity)> {
    let raw = scope_key.strip_prefix("dm:")?;
    let mut parts = raw.split(':');
    let a = parts.next()?.trim().parse::<Identity>().ok()?;
    let b = parts.next()?.trim().parse::<Identity>().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some((a, b))
}

fn ensure_scope_allowed(ctx: &ReducerContext, scope_key: &str) -> Result<(), String> {
    if let Some(channel_id) = parse_channel_scope(scope_key) {
        let channel_row = find_channel(ctx, channel_id)?;
        return require_channel_access(ctx, &channel_row, ctx.sender());
    }

    if let Some((a, b)) = parse_dm_scope(scope_key) {
        let me = ctx.sender();
        assert_or_err(
            a == me || b == me,
            "dm scope does not include sender identity",
        )?;
        let other = if a == me { b } else { a };

        let friend_row = find_friend_row(ctx, me, other)
            .ok_or_else(|| "friendship not accepted for dm scope".to_string())?;

        assert_or_err(
            friend_row.status == FriendStatus::Accepted,
            "friendship not accepted for dm scope",
        )?;
        return Ok(());
    }

    if let Some(group_id) = scope_key.strip_prefix("group:").and_then(|raw| raw.parse::<u64>().ok()) {
        return assert_or_err(is_group_member(ctx, group_id, ctx.sender()), "not a group member");
    }

    Err("invalid typing scope".to_string())
}

fn upsert_presence(ctx: &ReducerContext, online: bool, bump_interaction: bool) {
    if let Some(mut row) = ctx.db.presence_state().identity().find(ctx.sender()) {
        row.online = online;
        if bump_interaction {
            row.last_interaction_at = ctx.timestamp;
        }
        row.updated_at = ctx.timestamp;
        ctx.db.presence_state().identity().update(row);
    } else {
        ctx.db.presence_state().insert(PresenceState {
            identity: ctx.sender(),
            online,
            last_interaction_at: ctx.timestamp,
            updated_at: ctx.timestamp,
        });
    }
}

#[spacetimedb::reducer]
pub fn touch_presence(ctx: &ReducerContext) -> Result<(), String> {
    require_account(ctx)?;
    upsert_presence(ctx, true, true);
    Ok(())
}

#[spacetimedb::reducer]
pub fn set_presence_offline(ctx: &ReducerContext) -> Result<(), String> {
    require_account(ctx)?;
    upsert_presence(ctx, false, false);
    Ok(())
}

#[spacetimedb::reducer]
pub fn set_typing_state(
    ctx: &ReducerContext,
    scope_key: String,
    is_typing: bool,
) -> Result<(), String> {
    require_account(ctx)?;
    assert_or_err(
        !scope_key.trim().is_empty() && scope_key.len() <= 160,
        "invalid typing scope",
    )?;
    ensure_scope_allowed(ctx, &scope_key)?;

    let typing_key = format!("{scope_key}:{}", ctx.sender());

    if is_typing {
        if let Some(mut row) = ctx.db.typing_state().typing_key().find(&typing_key) {
            row.updated_at = ctx.timestamp;
            ctx.db.typing_state().typing_key().update(row);
        } else {
            ctx.db.typing_state().insert(TypingState {
                typing_key,
                scope_key,
                user_identity: ctx.sender(),
                updated_at: ctx.timestamp,
            });
        }
        upsert_presence(ctx, true, true);
    } else {
        ctx.db.typing_state().typing_key().delete(typing_key);
    }

    Ok(())
}
