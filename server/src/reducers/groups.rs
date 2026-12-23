//! Group DMs (.claude/plans/group-dms.md): 3–10 people, membership-gated.
//!
//! Every gate is a membership check here; the client's checks are UX only.
//! Blocks gate who can be *added* (as friendships do) but not group messages —
//! the client hides a blocked member's messages, as Discord does.

use std::collections::HashSet;

use spacetimedb::{Identity, ReducerContext, Table};

use crate::helpers::{
    assert_or_err, find_friend_row, has_block_either_direction, mark_voice_connected,
    mark_voice_connecting, next_id, require_account,
};
use crate::limits::{rate_limit, Bucket};
use crate::schema::*;
use crate::storage_refs::{
    AttachmentScope, group_message_owner_key, remove_references, sync_message_references,
};

pub(crate) const MAX_GROUP_MEMBERS: usize = 10;
const MIN_GROUP_MEMBERS: usize = 3;
const MAX_GROUP_NAME_CHARS: usize = 100;

pub(crate) fn group_member_key(group_id: u64, identity: Identity) -> String {
    format!("{group_id}:{identity}")
}

pub(crate) fn group_scope_key(group_id: u64) -> String {
    format!("group:{group_id}")
}

pub(crate) fn is_group_member(ctx: &ReducerContext, group_id: u64, identity: Identity) -> bool {
    ctx.db
        .group_member()
        .member_key()
        .find(group_member_key(group_id, identity))
        .is_some()
}

fn find_group(ctx: &ReducerContext, group_id: u64) -> Result<GroupConversation, String> {
    ctx.db
        .group_conversation()
        .id()
        .find(group_id)
        .ok_or_else(|| "group not found".to_string())
}

/// The group, provided the caller is a member of it.
fn require_group_member(ctx: &ReducerContext, group_id: u64) -> Result<GroupConversation, String> {
    let group = find_group(ctx, group_id)?;
    assert_or_err(is_group_member(ctx, group_id, ctx.sender()), "not a group member")?;
    Ok(group)
}

fn require_group_owner(ctx: &ReducerContext, group_id: u64) -> Result<GroupConversation, String> {
    let group = require_group_member(ctx, group_id)?;
    assert_or_err(group.owner_identity == ctx.sender(), "only the group owner can do that")?;
    Ok(group)
}

/// Only accepted friends of the person adding, with no block either way.
fn require_addable(ctx: &ReducerContext, identity: Identity) -> Result<(), String> {
    assert_or_err(identity != ctx.sender(), "cannot add yourself")?;
    assert_or_err(
        !has_block_either_direction(ctx, ctx.sender(), identity),
        "blocked relationship exists",
    )?;
    let friend = find_friend_row(ctx, ctx.sender(), identity)
        .ok_or_else(|| "you can only add friends to a group".to_string())?;
    assert_or_err(
        friend.status == FriendStatus::Accepted,
        "you can only add friends to a group",
    )
}

fn normalize_group_name(name: Option<String>) -> Result<Option<String>, String> {
    let Some(name) = name else { return Ok(None) };
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    assert_or_err(
        trimmed.chars().count() <= MAX_GROUP_NAME_CHARS && !trimmed.chars().any(char::is_control),
        "group name must be at most 100 characters without control characters",
    )?;
    Ok(Some(trimmed.to_string()))
}

fn validate_content(content: &str) -> Result<(), String> {
    assert_or_err((1..=4000).contains(&content.len()), "message must be 1-4000 chars")
}

fn insert_member(ctx: &ReducerContext, group_id: u64, identity: Identity) {
    ctx.db.group_member().insert(GroupMember {
        member_key: group_member_key(group_id, identity),
        group_id,
        user_identity: identity,
        added_by: ctx.sender(),
        joined_at: ctx.timestamp,
    });
}

/// Drops a membership and everything tied to it (voice presence, read cursor,
/// typing row). Deletes the whole group when the last member leaves, and hands
/// ownership to the earliest-joined remaining member when the owner leaves.
fn remove_member(ctx: &ReducerContext, group: GroupConversation, identity: Identity) {
    let group_id = group.id;
    let scope = group_scope_key(group_id);
    ctx.db.group_member().member_key().delete(group_member_key(group_id, identity));
    ctx.db.group_voice_participant().voice_key().delete(group_member_key(group_id, identity));
    ctx.db.read_state().read_key().delete(format!("{scope}:{identity}"));
    ctx.db.typing_state().typing_key().delete(format!("{scope}:{identity}"));

    let remaining: Vec<GroupMember> = ctx.db.group_member().group_id().filter(group_id).collect();
    if remaining.is_empty() {
        delete_group(ctx, group_id);
        return;
    }
    if group.owner_identity == identity {
        // ponytail: ties on joined_at (members added in one create) break by identity.
        let heir = remaining
            .iter()
            .min_by_key(|member| (member.joined_at, member.user_identity))
            .map(|member| member.user_identity)
            .expect("remaining is not empty");
        ctx.db.group_conversation().id().update(GroupConversation {
            owner_identity: heir,
            ..group
        });
    }
}

/// Group, messages and their storage references. Called once nobody is left.
fn delete_group(ctx: &ReducerContext, group_id: u64) {
    let message_ids: Vec<u64> = ctx.db.group_message().group_id().filter(group_id).map(|m| m.id).collect();
    for id in message_ids {
        remove_references(ctx, &group_message_owner_key(id));
        ctx.db.group_message().id().delete(id);
    }
    let voice_keys: Vec<String> = ctx
        .db
        .group_voice_participant()
        .group_id()
        .filter(group_id)
        .map(|row| row.voice_key)
        .collect();
    for key in voice_keys {
        ctx.db.group_voice_participant().voice_key().delete(key);
    }
    ctx.db.group_conversation().id().delete(group_id);
}

#[spacetimedb::reducer]
pub fn create_group(
    ctx: &ReducerContext,
    member_identities: Vec<Identity>,
    name: Option<String>,
) -> Result<(), String> {
    require_account(ctx)?;
    rate_limit(ctx, Bucket::Contact)?;
    let name = normalize_group_name(name)?;

    let mut seen = HashSet::new();
    let others: Vec<Identity> = member_identities
        .into_iter()
        .filter(|identity| *identity != ctx.sender() && seen.insert(*identity))
        .collect();
    let size = others.len() + 1;
    assert_or_err(
        (MIN_GROUP_MEMBERS..=MAX_GROUP_MEMBERS).contains(&size),
        "a group needs 3 to 10 members including you",
    )?;
    for identity in &others {
        require_addable(ctx, *identity)?;
    }

    let group = ctx.db.group_conversation().insert(GroupConversation {
        id: next_id!(ctx, group_conversation, id),
        name,
        owner_identity: ctx.sender(),
        created_at: ctx.timestamp,
    });
    insert_member(ctx, group.id, ctx.sender());
    for identity in others {
        insert_member(ctx, group.id, identity);
    }
    Ok(())
}

#[spacetimedb::reducer]
pub fn add_group_member(ctx: &ReducerContext, group_id: u64, identity: Identity) -> Result<(), String> {
    require_account(ctx)?;
    rate_limit(ctx, Bucket::Contact)?;
    require_group_member(ctx, group_id)?;
    assert_or_err(!is_group_member(ctx, group_id, identity), "already a group member")?;
    require_addable(ctx, identity)?;
    let size = ctx.db.group_member().group_id().filter(group_id).count();
    assert_or_err(size < MAX_GROUP_MEMBERS, "group is full")?;
    insert_member(ctx, group_id, identity);
    Ok(())
}

#[spacetimedb::reducer]
pub fn remove_group_member(ctx: &ReducerContext, group_id: u64, identity: Identity) -> Result<(), String> {
    require_account(ctx)?;
    let group = require_group_owner(ctx, group_id)?;
    assert_or_err(identity != ctx.sender(), "use leave_group to leave")?;
    assert_or_err(is_group_member(ctx, group_id, identity), "not a group member")?;
    remove_member(ctx, group, identity);
    Ok(())
}

#[spacetimedb::reducer]
pub fn leave_group(ctx: &ReducerContext, group_id: u64) -> Result<(), String> {
    require_account(ctx)?;
    let group = require_group_member(ctx, group_id)?;
    remove_member(ctx, group, ctx.sender());
    Ok(())
}

#[spacetimedb::reducer]
pub fn rename_group(ctx: &ReducerContext, group_id: u64, name: Option<String>) -> Result<(), String> {
    require_account(ctx)?;
    let group = require_group_owner(ctx, group_id)?;
    let name = normalize_group_name(name)?;
    ctx.db.group_conversation().id().update(GroupConversation { name, ..group });
    Ok(())
}

#[spacetimedb::reducer]
pub fn transfer_group_ownership(ctx: &ReducerContext, group_id: u64, identity: Identity) -> Result<(), String> {
    require_account(ctx)?;
    let group = require_group_owner(ctx, group_id)?;
    assert_or_err(is_group_member(ctx, group_id, identity), "new owner must be a group member")?;
    ctx.db.group_conversation().id().update(GroupConversation {
        owner_identity: identity,
        ..group
    });
    Ok(())
}

#[spacetimedb::reducer]
pub fn send_group_message(ctx: &ReducerContext, group_id: u64, content: String) -> Result<(), String> {
    require_account(ctx)?;
    rate_limit(ctx, Bucket::Message)?;
    validate_content(&content)?;
    require_group_member(ctx, group_id)?;

    let row = ctx.db.group_message().insert(GroupMessage {
        id: next_id!(ctx, group_message, id),
        group_id,
        sender_identity: ctx.sender(),
        content,
        sent_at: ctx.timestamp,
        edited_at: None,
    });
    sync_message_references(
        ctx,
        group_message_owner_key(row.id),
        &row.content,
        ctx.sender(),
        AttachmentScope::Group(group_id),
    )
}

#[spacetimedb::reducer]
pub fn edit_group_message(ctx: &ReducerContext, message_id: u64, new_content: String) -> Result<(), String> {
    require_account(ctx)?;
    rate_limit(ctx, Bucket::Message)?;
    validate_content(&new_content)?;
    let row = ctx
        .db
        .group_message()
        .id()
        .find(message_id)
        .ok_or_else(|| "group message not found".to_string())?;
    assert_or_err(row.sender_identity == ctx.sender(), "only the sender can edit a message")?;
    // A former member keeps no write access to the history they left behind.
    require_group_member(ctx, row.group_id)?;

    sync_message_references(
        ctx,
        group_message_owner_key(message_id),
        &new_content,
        ctx.sender(),
        AttachmentScope::Group(row.group_id),
    )?;
    ctx.db.group_message().id().update(GroupMessage {
        content: new_content,
        edited_at: Some(ctx.timestamp),
        ..row
    });
    Ok(())
}

/// Hard delete by the sender or the group owner.
#[spacetimedb::reducer]
pub fn delete_group_message(ctx: &ReducerContext, message_id: u64) -> Result<(), String> {
    require_account(ctx)?;
    let row = ctx
        .db
        .group_message()
        .id()
        .find(message_id)
        .ok_or_else(|| "group message not found".to_string())?;
    let group = require_group_member(ctx, row.group_id)?;
    assert_or_err(
        row.sender_identity == ctx.sender() || group.owner_identity == ctx.sender(),
        "only the sender or the group owner can delete a message",
    )?;
    remove_references(ctx, &group_message_owner_key(message_id));
    ctx.db.group_message().id().delete(message_id);
    Ok(())
}

// ─── Group calls ────────────────────────────────────────────────────────────

#[spacetimedb::reducer]
pub fn join_group_voice(ctx: &ReducerContext, group_id: u64) -> Result<(), String> {
    require_account(ctx)?;
    require_group_member(ctx, group_id)?;
    let key = group_member_key(group_id, ctx.sender());
    // A reload may rejoin before the previous socket's row is swept; replacing
    // your own presence does not take another slot.
    ctx.db.group_voice_participant().voice_key().delete(&key);
    let count = ctx.db.group_voice_participant().group_id().filter(group_id).count();
    assert_or_err(count < MAX_GROUP_MEMBERS, "group call is full")?;

    mark_voice_connecting(ctx, format!("group:{key}"));
    ctx.db.group_voice_participant().insert(GroupVoiceParticipant {
        voice_key: key,
        group_id,
        user_identity: ctx.sender(),
        joined_at: ctx.timestamp,
        muted: false,
        deafened: false,
        sharing_screen: false,
        sharing_camera: false,
        connection_id: ctx.connection_id(),
    });
    Ok(())
}

#[spacetimedb::reducer]
pub fn leave_group_voice(ctx: &ReducerContext, group_id: u64) -> Result<(), String> {
    require_account(ctx)?;
    let key = group_member_key(group_id, ctx.sender());
    if let Some(row) = ctx.db.group_voice_participant().voice_key().find(&key)
        && (row.connection_id.is_none() || row.connection_id == ctx.connection_id())
    {
        // A previous device finishing its leave must not remove a newer join.
        ctx.db.group_voice_participant().voice_key().delete(key);
    }
    Ok(())
}

#[spacetimedb::reducer]
pub fn update_group_voice_state(
    ctx: &ReducerContext,
    group_id: u64,
    muted: bool,
    deafened: bool,
    sharing_screen: bool,
    sharing_camera: bool,
) -> Result<(), String> {
    require_account(ctx)?;
    let row = ctx
        .db
        .group_voice_participant()
        .voice_key()
        .find(group_member_key(group_id, ctx.sender()))
        .ok_or_else(|| "not in this group call".to_string())?;
    mark_voice_connected(ctx, format!("group:{}", row.voice_key));
    ctx.db.group_voice_participant().voice_key().update(GroupVoiceParticipant {
        muted,
        deafened,
        sharing_screen,
        sharing_camera,
        ..row
    });
    Ok(())
}
