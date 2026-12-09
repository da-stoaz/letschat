//! Per-space roles: what a member may do, and whom they outrank.
//!
//! A member's standing in a space is the owner flag plus the union of their
//! roles' permission bits. The owner may do everything and outranks everyone.
//! Others outrank a member only when their highest role sits above that
//! member's highest role, so a moderator still cannot kick another moderator.
//!
//! Spaces from before roles hold no `space_role` rows until
//! `migrate_space_roles` runs. Until then a `Role::Moderator` member keeps the
//! moderator permissions through the legacy fallback below, so nothing changes
//! for them in between.

use spacetimedb::{Identity, ReducerContext, Table, ViewContext};

use crate::helpers::{assert_or_err, member_key, next_id};
use crate::schema::*;

pub(crate) const MANAGE_SPACE: u64 = 1 << 0;
pub(crate) const MANAGE_ROLES: u64 = 1 << 1;
pub(crate) const MANAGE_CHANNELS: u64 = 1 << 2;
pub(crate) const KICK_MEMBERS: u64 = 1 << 3;
pub(crate) const BAN_MEMBERS: u64 = 1 << 4;
pub(crate) const TIMEOUT_MEMBERS: u64 = 1 << 5;
pub(crate) const MANAGE_MESSAGES: u64 = 1 << 6;
pub(crate) const MANAGE_INVITES: u64 = 1 << 7;
pub(crate) const MANAGE_JOIN_REQUESTS: u64 = 1 << 8;
pub(crate) const VIEW_AUDIT_LOG: u64 = 1 << 9;
pub(crate) const ALL_PERMISSIONS: u64 = (1 << 10) - 1;
/// What `Role::Moderator` could do before roles existed: everything but the
/// space's own settings and its roles.
pub(crate) const MODERATOR_DEFAULT: u64 = ALL_PERMISSIONS & !MANAGE_SPACE & !MANAGE_ROLES;

pub(crate) const MAX_ROLES_PER_SPACE: usize = 50;

/// A member's standing in one space.
pub(crate) struct Standing {
    pub is_owner: bool,
    pub permissions: u64,
    /// Highest held role position; 0 for no role, `u32::MAX` for the owner.
    pub top: u32,
    pub role_ids: Vec<u64>,
    /// Pre-migration moderator: the legacy fallback is in effect.
    pub legacy_moderator: bool,
}

impl Standing {
    pub fn has(&self, permission: u64) -> bool {
        self.is_owner || self.permissions & permission == permission
    }

    /// May act on a member with standing `target` (kick, ban, timeout, roles).
    pub fn outranks(&self, target: &Standing) -> bool {
        !target.is_owner && (self.is_owner || self.top > target.top)
    }
}

fn standing_from(member: &ServerMember, held: Vec<SpaceRole>, space_has_moderator_role: bool) -> Standing {
    let is_owner = member.role == Role::Owner;
    let mut standing = Standing {
        is_owner,
        permissions: if is_owner { ALL_PERMISSIONS } else { 0 },
        top: if is_owner { u32::MAX } else { 0 },
        role_ids: held.iter().map(|role| role.id).collect(),
        legacy_moderator: false,
    };
    for role in &held {
        standing.permissions |= role.permissions;
        standing.top = standing.top.max(role.position);
    }
    if member.role == Role::Moderator && !space_has_moderator_role {
        standing.permissions |= MODERATOR_DEFAULT;
        standing.top = standing.top.max(1);
        standing.legacy_moderator = true;
    }
    standing
}

/// `None` when `who` is not a member of the space.
pub(crate) fn standing(ctx: &ReducerContext, server_id: u64, who: Identity) -> Option<Standing> {
    let member = ctx.db.server_member().member_key().find(member_key(server_id, who))?;
    let held = ctx
        .db
        .space_member_role()
        .user_identity()
        .filter(who)
        .filter(|row| row.server_id == server_id)
        .filter_map(|row| ctx.db.space_role().id().find(row.role_id))
        .collect();
    let has_moderator_role = moderator_role(ctx, server_id).is_some();
    Some(standing_from(&member, held, has_moderator_role))
}

/// The view-side twin of [`standing`]; views get a read-only database handle.
pub(crate) fn view_standing(ctx: &ViewContext, server_id: u64, who: Identity) -> Option<Standing> {
    let member = ctx.db.server_member().member_key().find(member_key(server_id, who))?;
    let held = ctx
        .db
        .space_member_role()
        .user_identity()
        .filter(who)
        .filter(|row| row.server_id == server_id)
        .filter_map(|row| ctx.db.space_role().id().find(row.role_id))
        .collect();
    let has_moderator_role = ctx
        .db
        .space_role()
        .server_id()
        .filter(server_id)
        .any(|role| role.legacy_moderator);
    Some(standing_from(&member, held, has_moderator_role))
}

pub(crate) fn require_standing(ctx: &ReducerContext, server_id: u64) -> Result<Standing, String> {
    standing(ctx, server_id, ctx.sender()).ok_or_else(|| "not a server member".to_string())
}

/// The caller's standing, provided it carries `permission`.
pub(crate) fn require_permission(ctx: &ReducerContext, server_id: u64, permission: u64) -> Result<Standing, String> {
    let standing = require_standing(ctx, server_id)?;
    assert_or_err(standing.has(permission), "insufficient permissions")?;
    Ok(standing)
}

pub(crate) fn require_owner(ctx: &ReducerContext, server_id: u64) -> Result<(), String> {
    let standing = require_standing(ctx, server_id)?;
    assert_or_err(standing.is_owner, "owner permission required")
}

/// The caller needs `permission` and must outrank `target`, who must be a member.
pub(crate) fn require_permission_over(
    ctx: &ReducerContext,
    server_id: u64,
    target: Identity,
    permission: u64,
) -> Result<Standing, String> {
    let actor = require_permission(ctx, server_id, permission)?;
    let target_standing =
        standing(ctx, server_id, target).ok_or_else(|| "target is not a member".to_string())?;
    assert_or_err(actor.outranks(&target_standing), "you can only act on members below your highest role")?;
    Ok(actor)
}

/// Whether a member with `standing` sees `channel`, given the roles allowed in.
pub(crate) fn channel_visible(standing: &Standing, channel: &Channel, allowed_roles: &[u64]) -> bool {
    if !channel.moderator_only || standing.has(MANAGE_CHANNELS) {
        return true;
    }
    if allowed_roles.is_empty() {
        // A pre-migration moderator-only channel has no access rows yet.
        return standing.legacy_moderator;
    }
    allowed_roles.iter().any(|role| standing.role_ids.contains(role))
}

pub(crate) fn channel_allowed_roles(ctx: &ReducerContext, channel_id: u64) -> Vec<u64> {
    ctx.db.channel_role_access().channel_id().filter(channel_id).map(|row| row.role_id).collect()
}

pub(crate) fn view_channel_allowed_roles(ctx: &ViewContext, channel_id: u64) -> Vec<u64> {
    ctx.db.channel_role_access().channel_id().filter(channel_id).map(|row| row.role_id).collect()
}

pub(crate) fn require_channel_access(ctx: &ReducerContext, channel: &Channel, caller: Identity) -> Result<(), String> {
    let standing = standing(ctx, channel.server_id, caller)
        .ok_or_else(|| "not a member of this channel server".to_string())?;
    assert_or_err(
        channel_visible(&standing, channel, &channel_allowed_roles(ctx, channel.id)),
        "you don't have access to this channel",
    )
}

// ─── Role rows ────────────────────────────────────────────────────────────────

pub(crate) fn moderator_role(ctx: &ReducerContext, server_id: u64) -> Option<SpaceRole> {
    ctx.db.space_role().server_id().filter(server_id).find(|role| role.legacy_moderator)
}

/// The space's Moderator role, created (with the pre-roles moderator
/// permissions) if the space has none yet.
pub(crate) fn ensure_moderator_role(ctx: &ReducerContext, server_id: u64) -> SpaceRole {
    if let Some(role) = moderator_role(ctx, server_id) {
        return role;
    }
    let position = ctx
        .db
        .space_role()
        .server_id()
        .filter(server_id)
        .map(|role| role.position)
        .max()
        .unwrap_or(0)
        + 1;
    ctx.db.space_role().insert(SpaceRole {
        id: next_id!(ctx, space_role, id),
        server_id,
        name: "Moderator".to_string(),
        color: None,
        permissions: MODERATOR_DEFAULT,
        position,
        legacy_moderator: true,
        created_at: ctx.timestamp,
    })
}

pub(crate) fn assignment_key(role_id: u64, user_identity: Identity) -> String {
    format!("{role_id}:{user_identity}")
}

pub(crate) fn access_key(channel_id: u64, role_id: u64) -> String {
    format!("{channel_id}:{role_id}")
}

/// Gives or takes a role, then keeps `ServerMember.role` mirroring the
/// Moderator role for clients that only know the fixed roles. Returns whether
/// anything changed.
pub(crate) fn set_assignment(ctx: &ReducerContext, role: &SpaceRole, user_identity: Identity, held: bool) -> bool {
    let key = assignment_key(role.id, user_identity);
    let exists = ctx.db.space_member_role().assignment_key().find(&key).is_some();
    if exists == held {
        return false;
    }
    if held {
        ctx.db.space_member_role().insert(SpaceMemberRole {
            assignment_key: key,
            role_id: role.id,
            server_id: role.server_id,
            user_identity,
        });
    } else {
        ctx.db.space_member_role().assignment_key().delete(&key);
    }
    if role.legacy_moderator {
        if let Some(mut member) = ctx.db.server_member().member_key().find(member_key(role.server_id, user_identity)) {
            if member.role != Role::Owner {
                member.role = if held { Role::Moderator } else { Role::Member };
                ctx.db.server_member().member_key().update(member);
            }
        }
    }
    true
}

/// Restricts a channel to `roles`, or opens it to everyone with `None`.
pub(crate) fn set_channel_restriction(ctx: &ReducerContext, channel: &mut Channel, roles: Option<&[u64]>) {
    for row in ctx.db.channel_role_access().channel_id().filter(channel.id).collect::<Vec<_>>() {
        ctx.db.channel_role_access().access_key().delete(&row.access_key);
    }
    channel.moderator_only = roles.is_some();
    for role_id in roles.unwrap_or_default() {
        ctx.db.channel_role_access().insert(ChannelRoleAccess {
            access_key: access_key(channel.id, *role_id),
            channel_id: channel.id,
            role_id: *role_id,
            server_id: channel.server_id,
        });
    }
}

/// Moves a space from the three fixed roles onto role rows: creates its
/// Moderator role, gives it to every `Role::Moderator` member, and lets it into
/// every moderator-only channel. Idempotent; spaces already migrated are skipped.
pub(crate) fn migrate_space(ctx: &ReducerContext, server_id: u64) {
    if moderator_role(ctx, server_id).is_some() {
        return;
    }
    let role = ensure_moderator_role(ctx, server_id);
    let moderators: Vec<Identity> = ctx
        .db
        .server_member()
        .server_id()
        .filter(server_id)
        .filter(|member| member.role == Role::Moderator)
        .map(|member| member.user_identity)
        .collect();
    for identity in moderators {
        set_assignment(ctx, &role, identity, true);
    }
    let restricted: Vec<Channel> = ctx
        .db
        .channel()
        .server_id()
        .filter(server_id)
        .filter(|channel| channel.moderator_only)
        .collect();
    for mut channel in restricted {
        if ctx.db.channel_role_access().channel_id().filter(channel.id).next().is_none() {
            set_channel_restriction(ctx, &mut channel, Some(&[role.id]));
        }
    }
}

/// Removes a member's role assignments in a space (leave, kick, ban).
pub(crate) fn remove_assignments(ctx: &ReducerContext, server_id: u64, user_identity: Identity) {
    let keys: Vec<String> = ctx
        .db
        .space_member_role()
        .user_identity()
        .filter(user_identity)
        .filter(|row| row.server_id == server_id)
        .map(|row| row.assignment_key)
        .collect();
    for key in keys {
        ctx.db.space_member_role().assignment_key().delete(&key);
    }
}

/// Removes every role, assignment and channel restriction of a deleted space.
pub(crate) fn remove_space_roles(ctx: &ReducerContext, server_id: u64) {
    for row in ctx.db.space_member_role().server_id().filter(server_id).collect::<Vec<_>>() {
        ctx.db.space_member_role().assignment_key().delete(&row.assignment_key);
    }
    for row in ctx.db.channel_role_access().server_id().filter(server_id).collect::<Vec<_>>() {
        ctx.db.channel_role_access().access_key().delete(&row.access_key);
    }
    for row in ctx.db.space_role().server_id().filter(server_id).collect::<Vec<_>>() {
        ctx.db.space_role().id().delete(row.id);
    }
}

pub(crate) fn assert_valid_role_fields(name: &str, color: Option<&str>, permissions: u64) -> Result<(), String> {
    assert_or_err((1..=32).contains(&name.chars().count()), "role name must be 1-32 characters")?;
    if let Some(color) = color {
        assert_or_err(
            color.len() == 7 && color.starts_with('#') && color[1..].bytes().all(|b| b.is_ascii_hexdigit()),
            "role color must look like #rrggbb",
        )?;
    }
    assert_or_err(permissions & !ALL_PERMISSIONS == 0, "unknown permission")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn member(role: Role) -> ServerMember {
        ServerMember {
            member_key: String::new(),
            server_id: 1,
            user_identity: Identity::ZERO,
            role,
            joined_at: spacetimedb::Timestamp::UNIX_EPOCH,
            timeout_until: None,
        }
    }

    fn role(id: u64, position: u32, permissions: u64) -> SpaceRole {
        SpaceRole {
            id,
            server_id: 1,
            name: String::new(),
            color: None,
            permissions,
            position,
            legacy_moderator: false,
            created_at: spacetimedb::Timestamp::UNIX_EPOCH,
        }
    }

    #[test]
    fn hierarchy_and_legacy_fallback() {
        let owner = standing_from(&member(Role::Owner), vec![], true);
        let moderator = standing_from(&member(Role::Member), vec![role(1, 2, MODERATOR_DEFAULT)], true);
        let helper = standing_from(&member(Role::Member), vec![role(2, 1, KICK_MEMBERS)], true);
        let plain = standing_from(&member(Role::Member), vec![], true);
        let legacy = standing_from(&member(Role::Moderator), vec![], false);

        assert!(owner.outranks(&moderator) && !moderator.outranks(&owner));
        assert!(moderator.outranks(&helper) && helper.outranks(&plain));
        assert!(!helper.outranks(&helper));
        assert!(helper.has(KICK_MEMBERS) && !helper.has(BAN_MEMBERS));
        assert!(legacy.has(BAN_MEMBERS) && !legacy.has(MANAGE_ROLES) && legacy.outranks(&plain));
        // Once the space has its Moderator role, the fixed role alone grants nothing.
        assert!(!standing_from(&member(Role::Moderator), vec![], true).has(BAN_MEMBERS));
    }

    #[test]
    fn restricted_channels() {
        let channel = Channel {
            id: 1, server_id: 1, name: String::new(), kind: ChannelKind::Text,
            position: 0, moderator_only: true, section: None,
        };
        let helper = standing_from(&member(Role::Member), vec![role(2, 1, 0)], true);
        let plain = standing_from(&member(Role::Member), vec![], true);
        assert!(channel_visible(&helper, &channel, &[2]));
        assert!(!channel_visible(&plain, &channel, &[2]));
        assert!(!channel_visible(&helper, &channel, &[]));
        let open = Channel { moderator_only: false, ..channel };
        assert!(channel_visible(&plain, &open, &[]));
    }
}
