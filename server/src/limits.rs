//! Per-account rate limits on the reducers that add rows or reach other people.
//!
//! Each account gets a token bucket per [`Bucket`], stored as one GCRA
//! "theoretical arrival time" in the private `rate_limit` table. A rejected
//! call fails the reducer, so its transaction (and the bucket update) rolls
//! back: being refused costs nothing and does not push the wait further out.
//!
//! ponytail: fixed budgets, generous enough that people never meet them. Make
//! them a `SystemSettings` field if an instance ever needs different numbers.

use spacetimedb::{ReducerContext, Table};

use crate::schema::{RateLimit, rate_limit};

const SECOND: i64 = 1_000_000;

#[derive(Clone, Copy)]
pub(crate) enum Bucket {
    /// Sending and editing messages in channels, DMs and groups.
    Message,
    /// Reaching other people: friend requests, space invites by DM, join
    /// requests, joining spaces, starting groups and adding group members.
    Contact,
    /// Creating spaces, channels, invite links and roles.
    Create,
}

impl Bucket {
    /// (one token every `interval` micros, at most `burst` saved up)
    fn budget(self) -> (i64, i64) {
        match self {
            Bucket::Message => (SECOND, 20),
            Bucket::Contact => (15 * SECOND, 20),
            Bucket::Create => (10 * SECOND, 30),
        }
    }

    fn name(self) -> &'static str {
        match self {
            Bucket::Message => "message",
            Bucket::Contact => "contact",
            Bucket::Create => "create",
        }
    }
}

/// Takes one token from the caller's `bucket`, or fails with how long to wait.
pub(crate) fn rate_limit(ctx: &ReducerContext, bucket: Bucket) -> Result<(), String> {
    let key = format!("{}:{}", ctx.sender().to_hex(), bucket.name());
    let now = ctx.timestamp.to_micros_since_unix_epoch();
    let (interval, burst) = bucket.budget();
    let row = ctx.db.rate_limit().key().find(&key);
    let tat = row.as_ref().map_or(0, |r| r.tat_micros);

    let tat_micros = gcra(tat, now, interval, burst).map_err(|wait| {
        let seconds = (wait + SECOND - 1) / SECOND;
        format!("You're doing that too often. Try again in {seconds} s.")
    })?;
    let next = RateLimit { key, tat_micros };
    if row.is_some() {
        ctx.db.rate_limit().key().update(next);
    } else {
        ctx.db.rate_limit().insert(next);
    }
    Ok(())
}

/// Generic cell rate algorithm. Returns the new arrival time, or the micros
/// to wait until the next call is allowed.
fn gcra(tat: i64, now: i64, interval: i64, burst: i64) -> Result<i64, i64> {
    let next = tat.max(now) + interval;
    let allowed_from = next - interval * burst;
    if allowed_from <= now {
        Ok(next)
    } else {
        Err(allowed_from - now)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn burst_then_refill() {
        let (interval, burst) = (SECOND, 3);
        let mut tat = 0;
        for _ in 0..burst {
            tat = gcra(tat, 100 * SECOND, interval, burst).expect("within burst");
        }
        assert_eq!(gcra(tat, 100 * SECOND, interval, burst), Err(SECOND));
        // One interval later exactly one more call fits.
        tat = gcra(tat, 101 * SECOND, interval, burst).expect("refilled");
        assert!(gcra(tat, 101 * SECOND, interval, burst).is_err());
        // A long pause refills to the full burst, never beyond it.
        for _ in 0..burst {
            tat = gcra(tat, 500 * SECOND, interval, burst).expect("full again");
        }
        assert!(gcra(tat, 500 * SECOND, interval, burst).is_err());
    }
}
