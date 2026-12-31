//! Each member's day as their group sees it. Working it out means reading every
//! event of the member's challenge, so the answer is kept until something it
//! depends on changes: their events, their settings, or their local day.
//!
//! The database lock is held only while one member's rows are read, never while
//! a projection runs, so a large group can't make anyone else wait.

use std::collections::HashMap;
use std::iter::once;
use std::sync::Mutex;

use drome_core::events::KIND_CUTOFF_CHANGED;
use drome_core::{
    project_group_presence, Challenge, ConfigChallengeSlot, ConfigExtrasSlot, EventRow, ExtraDef,
    GroupPresence, LocalInstant,
};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::Value;

use crate::error::ApiError;
use crate::AppState;

/// Members remembered at once. An entry is a few hundred bytes.
const CACHE_CAP: usize = 10_000;
const DAY_SECS: i64 = 86_400;

/// Everything stored that a member's day depends on. `next_server_seq` moves
/// with every event stored or renumbered, a slot's stamp with every edit.
#[derive(Clone, PartialEq, Eq)]
pub(crate) struct Version {
    pub challenge_id: String,
    pub next_server_seq: i64,
    pub challenge_stamp: (Option<i64>, Option<String>),
    pub extras_stamp: (Option<i64>, Option<String>),
}

struct Entry {
    version: Version,
    /// The answer holds from `from` until just before `until`.
    from: i64,
    until: i64,
    presence: Option<GroupPresence>,
}

#[derive(Default)]
pub(crate) struct PresenceCache(Mutex<HashMap<i64, Entry>>);

impl PresenceCache {
    fn get(&self, account_id: i64, version: &Version, now: i64) -> Option<Option<GroupPresence>> {
        let cache = self.0.lock().ok()?;
        cache
            .get(&account_id)
            .filter(|e| e.version == *version && (e.from..e.until).contains(&now))
            .map(|e| e.presence.clone())
    }

    fn put(&self, account_id: i64, entry: Entry, now: i64) {
        let Ok(mut cache) = self.0.lock() else {
            return;
        };
        if cache.len() >= CACHE_CAP {
            cache.retain(|_, e| e.until > now);
            if cache.len() >= CACHE_CAP {
                cache.clear();
            }
        }
        cache.insert(account_id, entry);
    }

    /// Drops what is remembered about a deleted account.
    pub(crate) fn forget(&self, account_id: i64) {
        if let Ok(mut cache) = self.0.lock() {
            cache.remove(&account_id);
        }
    }
}

/// The member's day now, or None when there is nothing to show: no settings on
/// file, or settings no day can be worked out from. One member's bad data must
/// never fail the whole group's view.
pub(crate) async fn member_presence(
    state: &AppState,
    account_id: i64,
    version: Version,
    now: i64,
) -> Result<Option<GroupPresence>, ApiError> {
    if let Some(known) = state.presence.get(account_id, &version, now) {
        return Ok(known);
    }
    let inputs = {
        let conn = state.db.lock().map_err(|_| ApiError::internal("db lock"))?;
        Inputs::load(&conn, account_id, &version.challenge_id)?
    };
    let (presence, until) = match inputs {
        Some(inputs) => inputs.project(now)?,
        None => (None, i64::MAX),
    };
    let entry = Entry {
        version,
        from: now,
        until,
        presence: presence.clone(),
    };
    state.presence.put(account_id, entry, now);
    // On a small machine this may be the only worker: let others have a turn
    // between members.
    tokio::task::yield_now().await;
    Ok(presence)
}

struct Inputs {
    challenge: Challenge,
    extras: Vec<ExtraDef>,
    /// In the order the client loads them, each with its payload still as text.
    events: Vec<(EventRow, String)>,
}

impl Inputs {
    /// None when the challenge's settings are not on file.
    fn load(
        conn: &Connection,
        account_id: i64,
        challenge_id: &str,
    ) -> Result<Option<Self>, ApiError> {
        let Some(slot) =
            load_slot::<ConfigChallengeSlot>(conn, account_id, "challenge", challenge_id)?
        else {
            return Ok(None);
        };
        let extras = load_slot::<ConfigExtrasSlot>(conn, account_id, "extras", challenge_id)?
            .map_or_else(Vec::new, |slot| slot.extras);
        Ok(Some(Self {
            challenge: slot.challenge,
            extras,
            events: load_events(conn, account_id, challenge_id)?,
        }))
    }

    /// The member's day at `now`, and the moment that answer may stop being true.
    fn project(self, now: i64) -> Result<(Option<GroupPresence>, i64), ApiError> {
        let events = self
            .events
            .into_iter()
            .map(|(event, payload)| {
                Ok(EventRow {
                    payload: serde_json::from_str(&payload)?,
                    ..event
                })
            })
            .collect::<serde_json::Result<Vec<_>>>()
            .map_err(ApiError::internal)?;
        // "Their today" is the server's now at the offset of the log they
        // synced last (docs/PHASE2.md group day-state), or before their first
        // log, the offset they started the challenge at.
        let tz_offset_secs = events
            .iter()
            .max_by_key(|e| e.id)
            .map_or(self.challenge.created_at.tz_offset_secs, |e| {
                e.logged_at.tz_offset_secs
            });
        let now = LocalInstant {
            epoch_secs: now,
            tz_offset_secs,
        };
        let until = holds_until(&self.challenge, &events, now);
        let presence = project_group_presence(&self.challenge, &events, &self.extras, now).ok();
        Ok((presence, until))
    }
}

/// The first moment after `now` at which the member's day could turn over: the
/// next cutoff, whichever of the cutoffs they have had is in force, or an event
/// logged by a clock that is ahead of ours.
fn holds_until(challenge: &Challenge, events: &[EventRow], now: LocalInstant) -> i64 {
    let wall = now.epoch_secs + i64::from(now.tz_offset_secs);
    let turns = once(i64::from(challenge.day_cutoff_minutes))
        .chain(
            events
                .iter()
                .filter(|e| e.kind == KIND_CUTOFF_CHANGED)
                .filter_map(|e| e.payload["day_cutoff_minutes"].as_i64()),
        )
        .map(|minutes| now.epoch_secs + DAY_SECS - (wall - minutes * 60).rem_euclid(DAY_SECS));
    let still_ahead = events
        .iter()
        .map(|e| e.logged_at.epoch_secs)
        .filter(|epoch| *epoch >= now.epoch_secs)
        // An event of this very second may count only from the next one on.
        .map(|epoch| epoch.max(now.epoch_secs + 1));
    turns.chain(still_ahead).min().unwrap_or(now.epoch_secs)
}

fn load_slot<T: serde::de::DeserializeOwned>(
    conn: &Connection,
    account_id: i64,
    slot: &str,
    challenge_id: &str,
) -> Result<Option<T>, ApiError> {
    let payload: Option<String> = conn
        .query_row(
            "SELECT payload FROM config_slot
             WHERE account_id = ?1 AND slot = ?2 AND challenge_id = ?3",
            params![account_id, slot, challenge_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(ApiError::internal)?;
    payload
        .map(|p| serde_json::from_str(&p).map_err(ApiError::internal))
        .transpose()
}

/// Ordered like the client loads them (`logged_at_epoch`, then insertion), with
/// `server_seq` standing in for the client's rowid.
fn load_events(
    conn: &Connection,
    account_id: i64,
    challenge_id: &str,
) -> Result<Vec<(EventRow, String)>, ApiError> {
    let mut stmt = conn
        .prepare(
            "SELECT server_seq, uuid, challenge_id, logged_at_epoch, tz_offset_secs,
                    effective_date, kind, payload, schema_version
             FROM event
             WHERE account_id = ?1 AND challenge_id = ?2
             ORDER BY logged_at_epoch, server_seq",
        )
        .map_err(ApiError::internal)?;
    let rows = stmt
        .query_map(params![account_id, challenge_id], |row| {
            let event = EventRow {
                id: row.get(0)?,
                uuid: row.get(1)?,
                challenge_id: row.get(2)?,
                logged_at: LocalInstant {
                    epoch_secs: row.get(3)?,
                    tz_offset_secs: row.get(4)?,
                },
                effective_date: row.get(5)?,
                kind: row.get(6)?,
                payload: Value::Null,
                schema_version: row.get(8)?,
            };
            Ok((event, row.get(7)?))
        })
        .map_err(ApiError::internal)?;
    rows.collect::<rusqlite::Result<_>>()
        .map_err(ApiError::internal)
}
