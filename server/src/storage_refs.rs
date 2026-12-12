use std::collections::HashSet;

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use serde::Deserialize;
use spacetimedb::{Identity, ReducerContext, Table, TimeDuration, Timestamp};

use crate::helpers::require_system_admin;
use crate::schema::*;

const MARKER_PREFIX: &str = "[[LC_ATTACHMENTS_V1:";
const MARKER_SUFFIX: &str = "]]";
const MAX_ATTACHMENTS_PER_MESSAGE: usize = 20;
const REFERENCE_STATE_ID: u8 = 1;
/// Quiet period after the last archive restore batch before a rebuild is trusted.
const RESTORE_QUIET_MICROS: i64 = 10 * 60 * 1_000_000;

#[derive(Deserialize)]
struct AttachmentPayload {
    v: u8,
    attachments: Vec<Attachment>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Attachment {
    storage_key: String,
}

#[derive(Clone, Copy)]
pub(crate) enum AttachmentScope {
    Channel(u64),
    DirectMessage(Identity),
    Group(u64),
}

pub(crate) fn message_owner_key(message_id: u64) -> String {
    format!("message:{message_id}")
}

pub(crate) fn direct_message_owner_key(message_id: u64) -> String {
    format!("dm:{message_id}")
}

pub(crate) fn group_message_owner_key(message_id: u64) -> String {
    format!("grp:{message_id}")
}

pub(crate) fn avatar_owner_key(username: &str) -> String {
    format!("avatar:{username}")
}

pub(crate) fn icon_owner_key(server_id: u64) -> String {
    format!("icon:{server_id}")
}

pub(crate) fn sync_message_references(
    ctx: &ReducerContext,
    owner_key: String,
    content: &str,
    sender: Identity,
    scope: AttachmentScope,
) -> Result<(), String> {
    let keys = attachment_keys(content)?;
    let sender_name = username(ctx, sender)?;
    let partner_name = match scope {
        AttachmentScope::DirectMessage(partner) => Some(username(ctx, partner)?),
        AttachmentScope::Channel(_) | AttachmentScope::Group(_) => None,
    };

    for key in &keys {
        ensure_not_claimed(ctx, key)?;
        let valid = match scope {
            AttachmentScope::Channel(channel_id) => {
                is_channel_key(key, channel_id, &sender_name) || is_legacy_key(key, &sender_name)
            }
            AttachmentScope::DirectMessage(_) => {
                is_dm_key(
                    key,
                    &sender_name,
                    partner_name.as_deref().unwrap_or_default(),
                ) || is_legacy_key(key, &sender_name)
            }
            AttachmentScope::Group(group_id) => is_group_key(key, group_id, &sender_name),
        };
        if !valid {
            return Err("attachment storage key does not match this message".into());
        }
    }

    replace_references(ctx, &owner_key, keys);
    Ok(())
}

/// Rebuild helper: archive rows were already accepted by the live reducers, so
/// recreate every syntactically valid reference without re-running current
/// scope rules that may have changed since the message was written. Never
/// fails: one legacy row with unparsable metadata, or a key whose object was
/// already collected, must not abort a whole restore batch or the rebuild.
pub(crate) fn restore_message_references(ctx: &ReducerContext, owner_key: String, content: &str) {
    let keys = attachment_keys(content).unwrap_or_default();
    replace_references(ctx, &owner_key, unclaimed(ctx, keys));
}

pub(crate) fn restore_single_reference(
    ctx: &ReducerContext,
    owner_key: String,
    storage_key: Option<&str>,
) {
    let keys = storage_key
        .filter(|key| key.starts_with("uploads/") && !key.contains(".."))
        .map(|key| vec![key.to_string()])
        .unwrap_or_default();
    replace_references(ctx, &owner_key, unclaimed(ctx, keys));
}

fn unclaimed(ctx: &ReducerContext, keys: Vec<String>) -> Vec<String> {
    keys.into_iter()
        .filter(|key| ensure_not_claimed(ctx, key).is_ok())
        .collect()
}

/// Called by the archive restore reducers: cleanup stops trusting the
/// reference table until a rebuild runs after the restore has gone quiet.
pub(crate) fn fence_archive_restore(ctx: &ReducerContext) {
    set_fence(ctx, ctx.timestamp);
}

/// Called by `init`. A freshly initialized database looks exactly like one that
/// `--delete-data` just wiped, and in the wipe case a rebuild over the empty
/// tables would let the collector delete every attachment before the archive
/// restore starts (BUG_ANALYSIS D7). So `init` fences indefinitely: the first
/// restore batch replaces it with a normal quiet-period fence, and
/// `release_storage_init_fence` lifts it when there is nothing to restore.
///
/// The fence sits `INIT_FENCE_OFFSET_MICROS` past the init time, which keeps it
/// from ever expiring and still records when `init` ran.
pub(crate) fn fence_fresh_database(ctx: &ReducerContext) {
    set_fence(ctx, ctx.timestamp + TimeDuration::from_micros(INIT_FENCE_OFFSET_MICROS));
}

/// ~1000 years: unreachable as a quiet period, far from overflowing an i64.
const INIT_FENCE_OFFSET_MICROS: i64 = 1000 * 365 * 24 * 3600 * 1_000_000;

/// When `init` ran, if `fence` is the init fence. A restore fence is "now";
/// only the init fence lies centuries ahead.
fn init_time(ctx: &ReducerContext, fence: &StorageRestoreFence) -> Option<Timestamp> {
    let micros = fence.last_restore_at.to_micros_since_unix_epoch();
    (micros > ctx.timestamp.to_micros_since_unix_epoch() + INIT_FENCE_OFFSET_MICROS / 2)
        .then(|| Timestamp::from_micros_since_unix_epoch(micros - INIT_FENCE_OFFSET_MICROS))
}

fn set_fence(ctx: &ReducerContext, last_restore_at: Timestamp) {
    if let Some(mut state) = ctx
        .db
        .storage_reference_state()
        .id()
        .find(REFERENCE_STATE_ID)
    {
        state.ready = false;
        ctx.db.storage_reference_state().id().update(state);
    }
    let fence = StorageRestoreFence {
        id: REFERENCE_STATE_ID,
        last_restore_at,
    };
    if ctx
        .db
        .storage_restore_fence()
        .id()
        .find(REFERENCE_STATE_ID)
        .is_some()
    {
        ctx.db.storage_restore_fence().id().update(fence);
    } else {
        ctx.db.storage_restore_fence().insert(fence);
    }
}

pub(crate) fn sync_avatar_reference(
    ctx: &ReducerContext,
    username: &str,
    storage_key: Option<&str>,
) -> Result<(), String> {
    let keys = match storage_key.filter(|key| !key.is_empty()) {
        // Scoped keys only: a legacy key skips the 10 MiB image-only limit that
        // /uploads/request enforces for avatars (BUG_ANALYSIS A16). A legacy
        // value already on the row survives, because update_profile only
        // validates a changed avatar.
        Some(key) if is_avatar_key(key, username) => {
            ensure_not_claimed(ctx, key)?;
            vec![key.to_string()]
        }
        Some(_) => return Err("avatar storage key does not belong to this account".into()),
        None => Vec::new(),
    };
    replace_references(ctx, &avatar_owner_key(username), keys);
    Ok(())
}

pub(crate) fn sync_icon_reference(
    ctx: &ReducerContext,
    server_id: u64,
    uploader: &str,
    storage_key: Option<&str>,
) -> Result<(), String> {
    let keys = match storage_key.filter(|key| !key.is_empty()) {
        // Scoped keys only, as for avatars; set_server_icon keeps an unchanged
        // legacy icon.
        Some(key) if is_icon_key(key, server_id, uploader) => {
            ensure_not_claimed(ctx, key)?;
            vec![key.to_string()]
        }
        Some(_) => return Err("space icon storage key does not belong to this space".into()),
        None => Vec::new(),
    };
    replace_references(ctx, &icon_owner_key(server_id), keys);
    Ok(())
}

pub(crate) fn remove_references(ctx: &ReducerContext, owner_key: &str) {
    let keys: Vec<String> = ctx
        .db
        .storage_reference()
        .by_owner_key()
        .filter(owner_key)
        .map(|row| row.reference_key)
        .collect();
    for key in keys {
        ctx.db.storage_reference().reference_key().delete(&key);
    }
}

/// Rebuilds the derived table from live authoritative rows. Core-api calls this
/// before its collector trusts an empty reference result, covering additive
/// upgrades, a core-api/module rolling-deploy window, and destructive restores.
///
/// ponytail: one transaction over every message and DM (BUG_ANALYSIS C9). It
/// runs only when the module reports references not ready — after an upgrade,
/// a wipe or a restore, i.e. during maintenance — so a pause of the writer
/// there is acceptable. Split it into cursor pages if it ever outgrows that.
#[spacetimedb::reducer]
pub fn rebuild_storage_references(ctx: &ReducerContext) -> Result<(), String> {
    require_system_admin(ctx)?;
    // Cheap readiness check on every cleanup sweep, even when there are no
    // attachment candidates. Restore reducers invalidate this durable state.
    if ctx.db.storage_reference_state().id().find(REFERENCE_STATE_ID)
        .is_some_and(|state| state.ready) {
        return Ok(());
    }
    if let Some(fence) = ctx.db.storage_restore_fence().id().find(REFERENCE_STATE_ID) {
        if init_time(ctx, &fence).is_some() {
            return Err("database was freshly initialized; restore the archive first, or call \
                        release_storage_init_fence if there is nothing to restore"
                .into());
        }
        if ctx.timestamp < fence.last_restore_at + TimeDuration::from_micros(RESTORE_QUIET_MICROS) {
            return Err("archive restore in progress; storage references not rebuilt yet".into());
        }
    }

    for row in ctx.db.storage_reference().iter().collect::<Vec<_>>() {
        ctx.db
            .storage_reference()
            .reference_key()
            .delete(&row.reference_key);
    }

    for row in ctx.db.message().iter() {
        if !row.deleted {
            restore_message_references(ctx, message_owner_key(row.id), &row.content);
        }
    }
    for row in ctx.db.direct_message().iter() {
        restore_message_references(ctx, direct_message_owner_key(row.id), &row.content);
    }
    for row in ctx.db.group_message().iter() {
        restore_message_references(ctx, group_message_owner_key(row.id), &row.content);
    }
    for row in ctx.db.user().iter() {
        restore_single_reference(
            ctx,
            avatar_owner_key(&row.username),
            row.avatar_url.as_deref(),
        );
    }
    for row in ctx.db.server().iter() {
        restore_single_reference(ctx, icon_owner_key(row.id), row.icon_url.as_deref());
    }

    let state = StorageReferenceState {
        id: REFERENCE_STATE_ID,
        ready: true,
    };
    if ctx
        .db
        .storage_reference_state()
        .id()
        .find(REFERENCE_STATE_ID)
        .is_some()
    {
        ctx.db.storage_reference_state().id().update(state);
    } else {
        ctx.db.storage_reference_state().insert(state);
    }
    Ok(())
}

/// Lifts the indefinite fence `init` sets, and only that one — a quiet-period
/// fence from a real restore stays. `Ok` means the fence is settled (lifted, or
/// not an init fence); core-api retries until then.
///
/// `oldest_object_at` is core-api's oldest retained object, `None` for none.
/// Objects older than `init` mean the database was wiped under existing
/// attachments, which must wait for the archive restore; on a fresh install
/// every object is newer. An operator starting over deliberately passes `None`.
#[spacetimedb::reducer]
pub fn release_storage_init_fence(
    ctx: &ReducerContext,
    oldest_object_at: Option<Timestamp>,
) -> Result<(), String> {
    require_system_admin(ctx)?;
    let Some(fence) = ctx.db.storage_restore_fence().id().find(REFERENCE_STATE_ID) else {
        return Ok(());
    };
    let Some(initialized_at) = init_time(ctx, &fence) else {
        return Ok(());
    };
    if oldest_object_at.is_some_and(|oldest| oldest < initialized_at) {
        return Err("stored attachments predate this database; restore the archive, or \
                    release the fence explicitly to let them be collected"
            .into());
    }
    ctx.db.storage_restore_fence().id().delete(REFERENCE_STATE_ID);
    Ok(())
}

/// Atomically tombstones only keys which still have no reference. Reducers that
/// create references check the same table, so claim-vs-attach has one serial
/// winner and cleanup can never delete an object that was attached afterwards.
#[spacetimedb::reducer]
pub fn claim_unreferenced_storage(
    ctx: &ReducerContext,
    batch_id: String,
    storage_keys: Vec<String>,
) -> Result<(), String> {
    require_system_admin(ctx)?;
    if batch_id.len() != 32 || !batch_id.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err("invalid storage cleanup batch id".into());
    }
    if storage_keys.len() > 500 {
        return Err("too many storage keys".into());
    }
    let ready = ctx
        .db
        .storage_reference_state()
        .id()
        .find(REFERENCE_STATE_ID)
        .map(|state| state.ready)
        .unwrap_or(false);
    if !ready {
        return Err("storage references are not ready".into());
    }

    let batch = StorageCleanupBatch {
        requester: ctx.sender(),
        batch_id: batch_id.clone(),
    };
    if ctx
        .db
        .storage_cleanup_batch()
        .requester()
        .find(ctx.sender())
        .is_some()
    {
        ctx.db.storage_cleanup_batch().requester().update(batch);
    } else {
        ctx.db.storage_cleanup_batch().insert(batch);
    }

    let mut seen = HashSet::new();
    for storage_key in storage_keys {
        if !seen.insert(storage_key.clone())
            || ctx
                .db
                .storage_reference()
                .by_storage_key()
                .filter(&storage_key)
                .next()
                .is_some()
        {
            continue;
        }
        if let Some(mut claim) = ctx
            .db
            .storage_deletion_claim()
            .storage_key()
            .find(&storage_key)
        {
            claim.batch_id = batch_id.clone();
            ctx.db.storage_deletion_claim().storage_key().update(claim);
            continue;
        }
        ctx.db
            .storage_deletion_claim()
            .insert(StorageDeletionClaim {
                storage_key,
                claimed_at: ctx.timestamp,
                batch_id: batch_id.clone(),
            });
    }
    Ok(())
}

fn ensure_not_claimed(ctx: &ReducerContext, storage_key: &str) -> Result<(), String> {
    if ctx
        .db
        .storage_deletion_claim()
        .storage_key()
        .find(storage_key.to_owned())
        .is_some()
    {
        return Err("attachment upload expired; upload the file again".into());
    }
    Ok(())
}

/// Re-derives a message's references from its content after
/// [`strip_attachment`] removed one; the remaining keys were validated when the
/// message was written.
pub(crate) fn resync_message_references(ctx: &ReducerContext, owner_key: &str, content: &str) {
    replace_references(ctx, owner_key, attachment_keys(content).unwrap_or_default());
}

pub(crate) enum Stripped {
    /// The message doesn't carry the file.
    Unchanged,
    /// The message without the file. Its name is kept under `removed`, which
    /// clients from 1.14 show as "File removed"; older clients ignore it.
    Updated(String),
    /// Nothing would be left: no text and no other file.
    Empty,
}

pub(crate) fn strip_attachment(content: &str, storage_key: &str) -> Result<Stripped, String> {
    let Some(start) = content.rfind(MARKER_PREFIX) else {
        return Ok(Stripped::Unchanged);
    };
    let invalid = || "invalid attachment metadata".to_string();
    let encoded = content[start + MARKER_PREFIX.len()..]
        .strip_suffix(MARKER_SUFFIX)
        .ok_or_else(invalid)?;
    let decoded = URL_SAFE_NO_PAD.decode(encoded).map_err(|_| invalid())?;
    let mut payload: serde_json::Value = serde_json::from_slice(&decoded).map_err(|_| invalid())?;
    let attachments = payload
        .get_mut("attachments")
        .and_then(|value| value.as_array_mut())
        .ok_or_else(invalid)?;
    let is_target = |entry: &serde_json::Value| {
        entry.get("storageKey").and_then(|key| key.as_str()).map(str::trim) == Some(storage_key)
    };
    let names: Vec<serde_json::Value> = attachments
        .iter()
        .filter(|entry| is_target(entry))
        .map(|entry| serde_json::json!({ "fileName": entry.get("fileName").cloned().unwrap_or_default() }))
        .collect();
    if names.is_empty() {
        return Ok(Stripped::Unchanged);
    }
    attachments.retain(|entry| !is_target(entry));
    let nothing_left = attachments.is_empty();

    let text = content[..start].trim_end();
    if text.is_empty() && nothing_left {
        return Ok(Stripped::Empty);
    }
    let removed = payload
        .as_object_mut()
        .ok_or_else(invalid)?
        .entry("removed")
        .or_insert_with(|| serde_json::Value::Array(Vec::new()));
    removed.as_array_mut().ok_or_else(invalid)?.extend(names);
    let marker = format!(
        "{MARKER_PREFIX}{}{MARKER_SUFFIX}",
        URL_SAFE_NO_PAD.encode(payload.to_string())
    );
    Ok(Stripped::Updated(if text.is_empty() { marker } else { format!("{text}\n\n{marker}") }))
}

fn replace_references(ctx: &ReducerContext, owner_key: &str, storage_keys: Vec<String>) {
    remove_references(ctx, owner_key);
    for storage_key in storage_keys {
        ctx.db.storage_reference().insert(StorageReference {
            reference_key: format!("{owner_key}:{storage_key}"),
            owner_key: owner_key.to_string(),
            storage_key,
        });
    }
}

fn attachment_keys(content: &str) -> Result<Vec<String>, String> {
    let Some(start) = content.rfind(MARKER_PREFIX) else {
        return Ok(Vec::new());
    };
    if !content.ends_with(MARKER_SUFFIX) {
        return Err("invalid attachment metadata".into());
    }
    let encoded = &content[start + MARKER_PREFIX.len()..content.len() - MARKER_SUFFIX.len()];
    let decoded = URL_SAFE_NO_PAD
        .decode(encoded)
        .map_err(|_| "invalid attachment metadata")?;
    let payload: AttachmentPayload =
        serde_json::from_slice(&decoded).map_err(|_| "invalid attachment metadata")?;
    if payload.v != 1 || payload.attachments.len() > MAX_ATTACHMENTS_PER_MESSAGE {
        return Err("invalid attachment metadata".into());
    }

    let mut seen = HashSet::new();
    let mut keys = Vec::with_capacity(payload.attachments.len());
    for attachment in payload.attachments {
        let key = attachment.storage_key.trim().to_string();
        if !key.starts_with("uploads/") || !seen.insert(key.clone()) {
            if key.starts_with("uploads/") {
                continue;
            }
            return Err("invalid attachment storage key".into());
        }
        keys.push(key);
    }
    Ok(keys)
}

fn username(ctx: &ReducerContext, identity: Identity) -> Result<String, String> {
    ctx.db
        .user()
        .identity()
        .find(identity)
        .map(|user| user.username)
        .ok_or_else(|| "attachment owner account not found".to_string())
}

fn parts(key: &str) -> Vec<&str> {
    key.split('/').collect()
}

fn is_channel_key(key: &str, channel_id: u64, uploader: &str) -> bool {
    let p = parts(key);
    p.len() == 5
        && p[0] == "uploads"
        && p[1] == "ch"
        && p[2] == channel_id.to_string()
        && p[3] == uploader
        && !p[4].is_empty()
}

fn is_dm_key(key: &str, uploader: &str, partner: &str) -> bool {
    let p = parts(key);
    p.len() == 5
        && p[0] == "uploads"
        && p[1] == "dm"
        && p[2] == uploader
        && p[3] == partner
        && !p[4].is_empty()
}

fn is_group_key(key: &str, group_id: u64, uploader: &str) -> bool {
    let p = parts(key);
    p.len() == 5
        && p[0] == "uploads"
        && p[1] == "grp"
        && p[2] == group_id.to_string()
        && p[3] == uploader
        && !p[4].is_empty()
}

fn is_avatar_key(key: &str, uploader: &str) -> bool {
    let p = parts(key);
    p.len() == 4 && p[0] == "uploads" && p[1] == "avatar" && p[2] == uploader && !p[3].is_empty()
}

fn is_icon_key(key: &str, server_id: u64, uploader: &str) -> bool {
    let p = parts(key);
    p.len() == 5
        && p[0] == "uploads"
        && p[1] == "icon"
        && p[2] == server_id.to_string()
        && p[3] == uploader
        && !p[4].is_empty()
}

fn is_legacy_key(key: &str, uploader: &str) -> bool {
    let p = parts(key);
    p.len() == 6
        && p[0] == "uploads"
        && p[1].len() == 4
        && p[1].bytes().all(|b| b.is_ascii_digit())
        && p[4] == uploader
        && !p[5].is_empty()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_the_browser_attachment_marker_and_deduplicates_keys() {
        let json = br#"{"v":1,"attachments":[{"storageKey":"uploads/ch/5/alice/a.png"},{"storageKey":"uploads/ch/5/alice/a.png"}]}"#;
        let marker = format!(
            "hello\n\n{MARKER_PREFIX}{}{MARKER_SUFFIX}",
            URL_SAFE_NO_PAD.encode(json)
        );
        assert_eq!(
            attachment_keys(&marker).unwrap(),
            ["uploads/ch/5/alice/a.png"]
        );
    }

    #[test]
    fn rejects_a_truncated_marker_instead_of_losing_its_reference() {
        assert!(attachment_keys("[[LC_ATTACHMENTS_V1:not-base64]]").is_err());
    }

    fn marker(json: &str) -> String {
        format!("{MARKER_PREFIX}{}{MARKER_SUFFIX}", URL_SAFE_NO_PAD.encode(json))
    }

    #[test]
    fn strips_one_file_and_keeps_its_name() {
        let a = r#"{"storageKey":"uploads/ch/5/alice/a.png","fileName":"a.png","fileSize":1,"mimeType":"image/png"}"#;
        let b = r#"{"storageKey":"uploads/ch/5/alice/b.pdf","fileName":"b.pdf","fileSize":2,"mimeType":"application/pdf"}"#;
        let content = format!("hello\n\n{}", marker(&format!(r#"{{"v":1,"attachments":[{a},{b}]}}"#)));

        let Stripped::Updated(updated) = strip_attachment(&content, "uploads/ch/5/alice/a.png").unwrap() else {
            panic!("expected an update");
        };
        assert!(updated.starts_with("hello\n\n"));
        assert_eq!(attachment_keys(&updated).unwrap(), vec!["uploads/ch/5/alice/b.pdf"]);
        let Stripped::Updated(text_only) = strip_attachment(&updated, "uploads/ch/5/alice/b.pdf").unwrap() else {
            panic!("the text stays");
        };
        assert!(attachment_keys(&text_only).unwrap().is_empty());
        let start = text_only.rfind(MARKER_PREFIX).unwrap();
        let payload: serde_json::Value = serde_json::from_slice(
            &URL_SAFE_NO_PAD.decode(&text_only[start + MARKER_PREFIX.len()..text_only.len() - MARKER_SUFFIX.len()]).unwrap(),
        )
        .unwrap();
        assert_eq!(payload["removed"], serde_json::json!([{ "fileName": "a.png" }, { "fileName": "b.pdf" }]));

        assert!(matches!(strip_attachment(&content, "uploads/ch/5/alice/other.png").unwrap(), Stripped::Unchanged));
        assert!(matches!(strip_attachment("no files here", "uploads/ch/5/alice/a.png").unwrap(), Stripped::Unchanged));
        let only_file = marker(&format!(r#"{{"v":1,"attachments":[{a}]}}"#));
        assert!(matches!(strip_attachment(&only_file, "uploads/ch/5/alice/a.png").unwrap(), Stripped::Empty));
    }
}

