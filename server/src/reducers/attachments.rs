use spacetimedb::ReducerContext;

use crate::helpers::{assert_or_err, require_account};
use crate::schema::*;
use crate::storage_refs::{
    Stripped, direct_message_owner_key, group_message_owner_key, message_owner_key,
    remove_references, resync_message_references, strip_attachment,
};

/// Takes one of the caller's files off every message of theirs that carries
/// it, so core-api can delete it and free the space (Settings → Storage). The
/// text stays and shows "File removed"; a message that was only the file is
/// deleted. Works without posting rights: removing your own file is always
/// allowed, like deleting your own message.
#[spacetimedb::reducer]
pub fn remove_my_attachment(ctx: &ReducerContext, storage_key: String) -> Result<(), String> {
    require_account(ctx)?;
    let owners: Vec<String> = ctx
        .db
        .storage_reference()
        .by_storage_key()
        .filter(&storage_key)
        .map(|row| row.owner_key)
        .collect();

    for owner in owners {
        let (kind, id) = owner.split_once(':').unwrap_or((owner.as_str(), ""));
        let id: Option<u64> = id.parse().ok();
        match (kind, id) {
            ("message", Some(id)) => {
                let Some(mut row) = ctx.db.message().id().find(id) else {
                    continue;
                };
                assert_or_err(
                    row.sender_identity == ctx.sender(),
                    "only the sender can remove a file",
                )?;
                match strip_attachment(&row.content, &storage_key)? {
                    Stripped::Unchanged => {}
                    Stripped::Updated(content) => {
                        resync_message_references(ctx, &message_owner_key(id), &content);
                        row.content = content;
                        ctx.db.message().id().update(row);
                    }
                    Stripped::Empty => {
                        // The same tombstone delete_message leaves.
                        row.deleted = true;
                        row.content = "[message deleted]".to_string();
                        row.edited_at = Some(ctx.timestamp);
                        ctx.db.message().id().update(row);
                        remove_references(ctx, &message_owner_key(id));
                        ctx.db.pinned_message().message_id().delete(id);
                    }
                }
            }
            ("dm", Some(id)) => {
                let Some(mut row) = ctx.db.direct_message().id().find(id) else {
                    continue;
                };
                assert_or_err(
                    row.sender_identity == ctx.sender(),
                    "only the sender can remove a file",
                )?;
                match strip_attachment(&row.content, &storage_key)? {
                    Stripped::Unchanged => {}
                    Stripped::Updated(content) => {
                        resync_message_references(ctx, &direct_message_owner_key(id), &content);
                        row.content = content;
                        ctx.db.direct_message().id().update(row);
                    }
                    Stripped::Empty => {
                        remove_references(ctx, &direct_message_owner_key(id));
                        ctx.db.direct_message().id().delete(id);
                    }
                }
            }
            ("grp", Some(id)) => {
                let Some(row) = ctx.db.group_message().id().find(id) else {
                    continue;
                };
                assert_or_err(
                    row.sender_identity == ctx.sender(),
                    "only the sender can remove a file",
                )?;
                match strip_attachment(&row.content, &storage_key)? {
                    Stripped::Unchanged => {}
                    Stripped::Updated(content) => {
                        resync_message_references(ctx, &group_message_owner_key(id), &content);
                        ctx.db
                            .group_message()
                            .id()
                            .update(GroupMessage { content, ..row });
                    }
                    Stripped::Empty => {
                        remove_references(ctx, &group_message_owner_key(id));
                        ctx.db.group_message().id().delete(id);
                    }
                }
            }
            _ => {
                return Err("this file is a profile picture or space icon; change it there".into());
            }
        }
    }
    Ok(())
}
