//! `POST /v1/sync` — push + pull in one round-trip (docs/PHASE2.md "Server").
//!
//! Push: dedup by uuid, assign a per-account monotone `server_seq`, ack.
//! Pull: active challenge events after the client's `last_server_seq` from other devices.
//! Config: per-slot last-writer-wins merge, plus the one-active-challenge
//! rule (first committed active challenge wins; a different incoming active
//! challenge is stored archived + sync_conflict and the response says so).
//! The active challenge changes in two cases only (docs/WEB.md): the request
//! names it in `replace_challenge_id`, or its days are over and the incoming
//! one is newer.

use axum::extract::State;
use axum::http::StatusCode;
use axum::{Extension, Json};
use drome_core::sync::{lww_wins, validate_challenge_slot, validate_wire_event};
use drome_core::time::{days_from_epoch, parse_date};
use drome_core::{
    events, Challenge, ConfigBlock, ConfigChallengeSlot, ConfigExtrasSlot, ConfigPresetsSlot,
    LocalInstant, WireEvent,
};
use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};

use crate::auth::{is_guest_only, Account};
use crate::error::ApiError;
use crate::AppState;

const MAX_WIRE_ID_LEN: usize = 64;

/// Cap on events returned per pull. A heavy first sign-in (or a post-reset
/// re-pull) could otherwise ship an account's ENTIRE history in one response,
/// which the client applies in a single core transaction on the main actor —
/// an unbounded batch janks the UI. The client re-triggers a round-trip while
/// `more` is set, draining the backlog across round-trips (mirroring push).
const PULL_LIMIT: i64 = 500;

/// What one account may store. A full 75 days is about 3,000 events of some 60
/// bytes each, so nobody using the app comes near this.
struct Limits {
    events: i64,
    /// All event payloads together.
    payload_bytes: i64,
    challenges: i64,
}

/// For a guest: an account that costs nothing to make.
const GUEST_LIMITS: Limits = Limits {
    events: 8_000,
    payload_bytes: 2_000_000,
    challenges: 20,
};
const ACCOUNT_LIMITS: Limits = Limits {
    events: 20_000,
    payload_bytes: 8_000_000,
    challenges: 50,
};
/// One config slot (a challenge, its presets or its extras) as JSON.
const MAX_SLOT_LEN: usize = 32 * 1024;

impl Limits {
    fn of(conn: &Connection, account_id: i64) -> Result<&'static Self, ApiError> {
        Ok(if is_guest_only(conn, account_id)? {
            &GUEST_LIMITS
        } else {
            &ACCOUNT_LIMITS
        })
    }
}

/// What an account may still add to its events.
struct Room {
    events: i64,
    payload_bytes: i64,
}

impl Room {
    fn left(conn: &Connection, account_id: i64) -> Result<Self, ApiError> {
        let limits = Limits::of(conn, account_id)?;
        let (events, payload_bytes): (i64, i64) = conn
            .query_row(
                "SELECT COUNT(*), COALESCE(SUM(octet_length(payload)), 0)
                 FROM event WHERE account_id = ?1",
                params![account_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .map_err(ApiError::internal)?;
        Ok(Self {
            events: limits.events - events,
            payload_bytes: limits.payload_bytes - payload_bytes,
        })
    }

    /// Refuses the whole push when an event doesn't fit. The client recognises
    /// the code and syncs with no events, which always works: what other
    /// devices logged keeps arriving, and nothing here is lost or acked.
    fn take(&mut self, payload: &str) -> Result<(), ApiError> {
        self.events -= 1;
        self.payload_bytes -= payload.len() as i64;
        if self.events < 0 || self.payload_bytes < 0 {
            return Err(ApiError::new(
                StatusCode::CONFLICT,
                "too_many_events",
                "Your account is full. New entries stay on this device.",
            ));
        }
        Ok(())
    }
}

#[derive(Debug, Deserialize)]
pub struct SyncRequest {
    /// The pushing device's stable id (event provenance + pull self-echo
    /// suppression).
    pub device_id: String,
    #[serde(default)]
    pub last_server_seq: i64,
    #[serde(default)]
    pub events: Vec<WireEvent>,
    /// The client's config block (challenge settings, presets, extras). JSON
    /// object; absent slots are `null`.
    #[serde(default)]
    pub config: ConfigBlock,
    /// The account's current active challenge, when the person has chosen to
    /// start the pushed one in its place. Ignored if it names any other.
    #[serde(default)]
    pub replace_challenge_id: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct SyncResponse {
    /// Uuids the server has (newly stored or already present): the client
    /// advances its push watermark past these.
    pub acked_uuids: Vec<String>,
    /// Events with `server_seq > last_server_seq` from other devices.
    pub events: Vec<WireEvent>,
    /// The client's new pull cursor (never less than what it sent).
    pub new_last_server_seq: i64,
    /// True when the pull was capped at `PULL_LIMIT` and events remain past
    /// `new_last_server_seq`; the client re-syncs to drain them.
    pub more: bool,
    /// The account's canonical config after the LWW merge (the active
    /// challenge's slots).
    pub config: ConfigBlock,
    /// Set when this device's active challenge lost the one-active-challenge
    /// race — its challenge was archived; the winner is in `config`.
    pub active_challenge_conflict: Option<ActiveChallengeConflict>,
}

#[derive(Debug, Serialize)]
pub struct ActiveChallengeConflict {
    pub archived_challenge_id: String,
    pub winner_challenge_id: String,
}

pub async fn sync_handler(
    State(state): State<AppState>,
    Extension(account): Extension<Account>,
    Json(req): Json<SyncRequest>,
) -> Result<Json<SyncResponse>, ApiError> {
    let now = state.now_epoch();
    let mut conn = state.db.lock().map_err(|_| ApiError::internal("db lock"))?;
    exchange(&mut conn, account.id, req, now).map(Json)
}

/// Executes one sync round-trip for an authenticated account.
pub fn exchange(
    conn: &mut Connection,
    account_id: i64,
    req: SyncRequest,
    now_epoch: i64,
) -> Result<SyncResponse, ApiError> {
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(ApiError::internal)?;
    let initial_active_id: Option<String> = tx
        .query_row(
            "SELECT active_challenge_id FROM account WHERE id = ?1",
            [account_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(ApiError::internal)?
        .ok_or_else(|| ApiError::unauthorized("bad_session", "account not found"))?;

    if req.device_id.trim().is_empty() || req.device_id.len() > MAX_WIRE_ID_LEN {
        return Err(ApiError::bad_request(
            "device_id must be a non-empty identifier",
        ));
    }
    if req.last_server_seq < 0 {
        return Err(ApiError::bad_request("last_server_seq must be >= 0"));
    }

    // --- 1. Push: dedup by uuid, assign server_seq -------------------------
    let first_new_seq = peek_server_seq(&tx, account_id)?;
    let mut acked = Vec::with_capacity(req.events.len());
    // Worked out for the first new event, so a sync that only pulls or repeats
    // itself is never refused.
    let mut room: Option<Room> = None;
    for e in &req.events {
        validate_wire_event(e)?; // shared core validation (400 on malformed)
        let exists: bool = tx
            .query_row(
                "SELECT COUNT(*) > 0 FROM event WHERE account_id = ?1 AND uuid = ?2",
                params![account_id, e.uuid],
                |r| r.get(0),
            )
            .map_err(ApiError::internal)?;
        if !exists {
            let seq = next_server_seq(&tx, account_id)?;
            // Defense in depth: the client strips photo refs before push, but
            // the server strips again so a non-compliant client can never
            // land a ref (docs/PHASE2.md: photos never sync in Phase 2).
            let payload = wire_payload(&e.kind, &e.payload_json);
            if room.is_none() {
                room = Some(Room::left(&tx, account_id)?);
            }
            if let Some(room) = &mut room {
                room.take(&payload)?;
            }
            tx.execute(
                "INSERT INTO event (account_id, uuid, server_seq, device_id, challenge_id,
                                    logged_at_epoch, tz_offset_secs, effective_date, kind,
                                    payload, schema_version)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
                params![
                    account_id,
                    e.uuid,
                    seq,
                    req.device_id,
                    e.challenge_id,
                    e.logged_at_epoch,
                    e.tz_offset_secs,
                    e.effective_date,
                    e.kind,
                    payload,
                    e.schema_version,
                ],
            )
            .map_err(ApiError::internal)?;
        }
        acked.push(e.uuid.clone());
    }

    // --- 2. Config LWW merge + one-active-challenge rule -------------------
    let mut active_id = initial_active_id.clone();
    let conflict = merge_config(
        &tx,
        account_id,
        &mut active_id,
        &req.config,
        req.replace_challenge_id.as_deref(),
        now_epoch,
    )?;
    if active_id != initial_active_id {
        if let Some(active) = &active_id {
            restamp_events(&tx, account_id, active, first_new_seq)?;
        }
        tx.execute(
            "UPDATE account SET active_challenge_id = ?1 WHERE id = ?2",
            params![active_id, account_id],
        )
        .map_err(ApiError::internal)?;
    }

    // --- 3. Pull: newer events from OTHER devices -------------------------
    // Scoped to the account's ACTIVE challenge: a loser challenge's events are
    // stored (they got server_seqs on push) but must never propagate, or every
    // device would receive orphan rows referencing an archived challenge whose
    // config is not pullable (docs/PHASE2.md: only the winner's config is
    // canonical). Filtering pull by the active challenge id keeps the shared
    // history to exactly the one active challenge.
    let pulled = pull_events(
        &tx,
        account_id,
        req.last_server_seq,
        &req.device_id,
        active_id.as_deref(),
        PULL_LIMIT,
    )?;
    let max_seq: i64 = tx
        .query_row(
            "SELECT COALESCE(MAX(server_seq), 0) FROM event WHERE account_id = ?1",
            params![account_id],
            |r| r.get(0),
        )
        .map_err(ApiError::internal)?;
    // When the pull filled the cap, more events may remain: advance the cursor
    // ONLY to the last event actually returned (never to `max_seq`, which would
    // silently skip the un-returned tail) and tell the client to drain the rest
    // in another round-trip. Otherwise the client has caught up, so the cursor
    // jumps past its own just-pushed events (excluded above, already local) to
    // the account's max seq.
    let capped = pulled.len() as i64 >= PULL_LIMIT;
    let last_pulled_seq = pulled.last().map(|(seq, _)| *seq);
    let events: Vec<WireEvent> = pulled.into_iter().map(|(_, e)| e).collect();
    let (new_last_server_seq, more) = match last_pulled_seq {
        Some(last) if capped && last < max_seq => (last, true),
        _ => (req.last_server_seq.max(max_seq), false),
    };

    // --- 4. Return the merged winning config ------------------------------
    let config = load_config_block(&tx, account_id, active_id.as_deref())?;
    let response = SyncResponse {
        acked_uuids: acked,
        events,
        new_last_server_seq,
        more,
        config,
        active_challenge_conflict: conflict,
    };
    tx.commit().map_err(ApiError::internal)?;
    Ok(response)
}

fn peek_server_seq(tx: &Transaction, account_id: i64) -> Result<i64, ApiError> {
    tx.query_row(
        "SELECT next_server_seq FROM account WHERE id = ?1",
        params![account_id],
        |r| r.get(0),
    )
    .map_err(ApiError::internal)
}

fn next_server_seq(tx: &Transaction, account_id: i64) -> Result<i64, ApiError> {
    let seq = peek_server_seq(tx, account_id)?;
    set_next_server_seq(tx, account_id, seq + 1)?;
    Ok(seq)
}

fn set_next_server_seq(tx: &Transaction, account_id: i64, seq: i64) -> Result<(), ApiError> {
    tx.execute(
        "UPDATE account SET next_server_seq = ?1 WHERE id = ?2",
        params![seq, account_id],
    )
    .map_err(ApiError::internal)?;
    Ok(())
}

/// Moves a newly active challenge's earlier events to the end of the sequence.
///
/// Pulls carry only the active challenge, but every device's cursor moves past
/// the events it was not sent. Those stored before this challenge became active
/// would therefore never reach a device that synced in the meantime. With fresh
/// numbers each device pulls them all once; UUIDs it already holds are skipped.
/// Does nothing when the challenge's events all arrived in this exchange.
fn restamp_events(
    tx: &Transaction,
    account_id: i64,
    challenge_id: &str,
    first_new_seq: i64,
) -> Result<(), ApiError> {
    let has_earlier: bool = tx
        .query_row(
            "SELECT EXISTS (SELECT 1 FROM event
             WHERE account_id = ?1 AND challenge_id = ?2 AND server_seq < ?3)",
            params![account_id, challenge_id, first_new_seq],
            |r| r.get(0),
        )
        .map_err(ApiError::internal)?;
    if !has_earlier {
        return Ok(());
    }
    let next = peek_server_seq(tx, account_id)?;
    let moved = tx
        .execute(
            "WITH ordered AS (
                 SELECT uuid, ROW_NUMBER() OVER (ORDER BY server_seq) - 1 AS n
                 FROM event WHERE account_id = ?1 AND challenge_id = ?2
             )
             UPDATE event SET server_seq = ?3 + ordered.n
             FROM ordered
             WHERE event.account_id = ?1 AND event.uuid = ordered.uuid",
            params![account_id, challenge_id, next],
        )
        .map_err(ApiError::internal)?;
    set_next_server_seq(tx, account_id, next + moved as i64)
}

fn wire_payload(kind: &str, payload_json: &str) -> String {
    if kind == events::KIND_PHOTO_DONE {
        r#"{"photo_ref":null}"#.to_owned()
    } else {
        payload_json.to_owned()
    }
}

/// Returns up to `limit` newer events from OTHER devices under the active
/// challenge, each paired with its `server_seq` (so the caller can advance the
/// cursor exactly to the last event returned when the batch is capped).
fn pull_events(
    tx: &Transaction,
    account_id: i64,
    after_seq: i64,
    exclude_device: &str,
    active_id: Option<&str>,
    limit: i64,
) -> Result<Vec<(i64, WireEvent)>, ApiError> {
    // No active challenge => nothing canonical to hand out. (Events only exist
    // once a challenge has been synced, and any event not under the active
    // challenge belongs to an archived loser and must not propagate.)
    let Some(active) = active_id else {
        return Ok(Vec::new());
    };
    let mut stmt = tx
        .prepare(
            "SELECT server_seq, uuid, challenge_id, logged_at_epoch, tz_offset_secs,
                    effective_date, kind, payload, schema_version
             FROM event
             WHERE account_id = ?1 AND server_seq > ?2 AND device_id != ?3
               AND challenge_id = ?4
             ORDER BY server_seq
             LIMIT ?5",
        )
        .map_err(ApiError::internal)?;
    let rows = stmt
        .query_map(
            params![account_id, after_seq, exclude_device, active, limit],
            |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    WireEvent {
                        uuid: row.get(1)?,
                        challenge_id: row.get(2)?,
                        logged_at_epoch: row.get(3)?,
                        tz_offset_secs: row.get(4)?,
                        effective_date: row.get(5)?,
                        kind: row.get(6)?,
                        payload_json: row.get(7)?,
                        schema_version: row.get(8)?,
                    },
                ))
            },
        )
        .map_err(ApiError::internal)?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(ApiError::internal)?);
    }
    Ok(out)
}

// --- config merge ----------------------------------------------------------

fn merge_config(
    tx: &Transaction,
    account_id: i64,
    active_id: &mut Option<String>,
    config: &ConfigBlock,
    replace_id: Option<&str>,
    now_epoch: i64,
) -> Result<Option<ActiveChallengeConflict>, ApiError> {
    let mut conflict = None;

    if let Some(cs) = &config.challenge {
        let c = &cs.challenge;
        if c.id.trim().is_empty() || c.id.len() > MAX_WIRE_ID_LEN {
            return Err(ApiError::bad_request(
                "challenge id must be a non-empty identifier",
            ));
        }
        // Validate the FULL challenge config on ingest (start_date parses,
        // length/cutoff/waking/goal in range), mirroring `validate_wire_event`
        // for events. Without this a member's malformed config is stored
        // verbatim and later faults the group-presence projection, 500-ing the
        // WHOLE group view for everyone (docs/PHASE2.md group privacy). Applies
        // to both the active and the archived-loser branch below. A DromeError
        // maps to 400 via `From<DromeError>` (error.rs).
        validate_challenge_slot(cs)?;
        let stamp = (cs.updated_at_epoch, cs.device_id.as_str());
        if c.active {
            let current = active_id.clone();
            match current.as_deref() {
                // First active challenge for the account wins.
                None => {
                    activate_challenge(tx, account_id, cs)?;
                    *active_id = Some(c.id.clone());
                }
                Some(winner) if winner == c.id => {
                    upsert_slot(
                        tx,
                        account_id,
                        "challenge",
                        &c.id,
                        stamp,
                        &to_json(cs)?,
                        false,
                    )?;
                }
                // Started on purpose in place of the current one, or after its
                // days ran out: the current one is archived, with no conflict.
                Some(old)
                    if replace_id == Some(old)
                        || succeeds_finished(tx, account_id, old, cs, now_epoch)? =>
                {
                    activate_challenge(tx, account_id, cs)?;
                    set_stored_active(tx, account_id, old, false)?;
                    *active_id = Some(c.id.clone());
                }
                Some(winner) => {
                    // A different active challenge: store it archived. It is a
                    // conflict unless the account itself once had it active and
                    // moved on; then this device is only behind.
                    let was_active = was_once_active(tx, account_id, &c.id)?;
                    let mut loser = cs.clone();
                    loser.challenge.active = false;
                    upsert_slot(
                        tx,
                        account_id,
                        "challenge",
                        &c.id,
                        stamp,
                        &to_json(&loser)?,
                        !was_active,
                    )?;
                    // A device that is behind takes the new challenge from
                    // `config` by plain last-writer-wins, and needs no conflict
                    // notice. If it edited the old one after the new one
                    // began, its stamp would win and it would stay split
                    // forever, so the conflict signal has to move it.
                    if !(was_active && stored_slot_beats(tx, account_id, winner, stamp)?) {
                        conflict = Some(ActiveChallengeConflict {
                            archived_challenge_id: c.id.clone(),
                            winner_challenge_id: winner.to_string(),
                        });
                    }
                }
            }
        } else {
            upsert_slot(
                tx,
                account_id,
                "challenge",
                &c.id,
                stamp,
                &to_json(cs)?,
                false,
            )?;
        }
    }

    if let Some(ps) = &config.presets {
        let stamp = (ps.updated_at_epoch, ps.device_id.as_str());
        upsert_slot(
            tx,
            account_id,
            "presets",
            &ps.challenge_id,
            stamp,
            &to_json(ps)?,
            false,
        )?;
    }
    if let Some(xs) = &config.extras {
        let stamp = (xs.updated_at_epoch, xs.device_id.as_str());
        upsert_slot(
            tx,
            account_id,
            "extras",
            &xs.challenge_id,
            stamp,
            &to_json(xs)?,
            false,
        )?;
    }

    Ok(conflict)
}

/// Stores `cs` as the account's active challenge. It may already be on file as
/// an archived conflict loser under this very stamp (a retry after a lost
/// response), so the active flag is set whichever stamp wins.
///
/// A challenge started on a store that already had one can arrive under the
/// old one's stamp. Its settings can't be older than the challenge itself, and
/// saying so lets devices that are behind take it by plain last-writer-wins.
fn activate_challenge(
    tx: &Transaction,
    account_id: i64,
    cs: &ConfigChallengeSlot,
) -> Result<(), ApiError> {
    let mut cs = cs.clone();
    cs.updated_at_epoch = cs.updated_at_epoch.max(cs.challenge.created_at.epoch_secs);
    upsert_slot(
        tx,
        account_id,
        "challenge",
        &cs.challenge.id,
        (cs.updated_at_epoch, cs.device_id.as_str()),
        &to_json(&cs)?,
        false,
    )?;
    set_stored_active(tx, account_id, &cs.challenge.id, true)
}

/// Flips the active flag of a stored challenge without touching its LWW stamp.
/// Becoming active also clears an old conflict label.
fn set_stored_active(
    tx: &Transaction,
    account_id: i64,
    challenge_id: &str,
    active: bool,
) -> Result<(), ApiError> {
    let Some(mut slot) =
        load_slot::<ConfigChallengeSlot>(tx, account_id, "challenge", challenge_id)?
    else {
        return Ok(());
    };
    slot.challenge.active = active;
    tx.execute(
        "UPDATE config_slot SET payload = ?1, sync_conflict = 0
         WHERE account_id = ?2 AND slot = 'challenge' AND challenge_id = ?3",
        params![to_json(&slot)?, account_id, challenge_id],
    )
    .map_err(ApiError::internal)?;
    Ok(())
}

/// True when the account's current challenge has run out of days and `next`,
/// created after it, has not: someone who finished once is starting again. Two
/// finished challenges are the ordinary conflict, so an old phone turning up
/// late can't swap one history for another.
fn succeeds_finished(
    tx: &Transaction,
    account_id: i64,
    current_id: &str,
    next: &ConfigChallengeSlot,
    now_epoch: i64,
) -> Result<bool, ApiError> {
    let Some(current) = load_slot::<ConfigChallengeSlot>(tx, account_id, "challenge", current_id)?
    else {
        return Ok(false);
    };
    let (current, next) = (&current.challenge, &next.challenge);
    // "Now" where the new challenge was created, which is the latest word on
    // where this person is.
    let now = LocalInstant {
        epoch_secs: now_epoch,
        tz_offset_secs: next.created_at.tz_offset_secs,
    };
    Ok(next.created_at.epoch_secs > current.created_at.epoch_secs
        && is_over(current, now)?
        && !is_over(next, now)?)
}

/// Whether the challenge's last day has ended. A day lasts until the cutoff
/// after midnight.
fn is_over(challenge: &Challenge, now: LocalInstant) -> Result<bool, ApiError> {
    let today =
        (now.wall_secs()? - i64::from(challenge.day_cutoff_minutes) * 60).div_euclid(86_400);
    let end =
        days_from_epoch(parse_date(&challenge.start_date)?) + i64::from(challenge.length_days);
    Ok(today >= end)
}

/// A challenge on file without the conflict label was the account's active one
/// at some point.
fn was_once_active(
    tx: &Transaction,
    account_id: i64,
    challenge_id: &str,
) -> Result<bool, ApiError> {
    tx.query_row(
        "SELECT EXISTS (SELECT 1 FROM config_slot
         WHERE account_id = ?1 AND slot = 'challenge' AND challenge_id = ?2
           AND sync_conflict = 0)",
        params![account_id, challenge_id],
        |r| r.get(0),
    )
    .map_err(ApiError::internal)
}

/// Whether the stored settings of `challenge_id` win last-writer-wins against
/// `stamp`, exactly as the client will judge them.
fn stored_slot_beats(
    tx: &Transaction,
    account_id: i64,
    challenge_id: &str,
    stamp: (i64, &str),
) -> Result<bool, ApiError> {
    Ok(
        load_slot::<ConfigChallengeSlot>(tx, account_id, "challenge", challenge_id)?.is_some_and(
            |slot| {
                lww_wins(
                    (slot.updated_at_epoch, slot.device_id.as_str()),
                    Some(stamp),
                )
            },
        ),
    )
}

/// Stores `payload` for a config slot only when its `(updated_at, device_id)`
/// stamp strictly beats the stored one (last-writer-wins). `sync_conflict`
/// marks a challenge that lost the one-active-challenge race.
fn upsert_slot(
    tx: &Transaction,
    account_id: i64,
    slot: &str,
    challenge_id: &str,
    stamp: (i64, &str),
    payload: &str,
    sync_conflict: bool,
) -> Result<(), ApiError> {
    let existing: Option<(i64, String)> = tx
        .query_row(
            "SELECT updated_at_epoch, device_id FROM config_slot
             WHERE account_id = ?1 AND slot = ?2 AND challenge_id = ?3",
            params![account_id, slot, challenge_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(ApiError::internal)?;
    let wins = lww_wins(stamp, existing.as_ref().map(|(t, d)| (*t, d.as_str())));
    if !wins {
        return Ok(());
    }
    if payload.len() > MAX_SLOT_LEN {
        return Err(ApiError::bad_request("those settings are too long to sync"));
    }
    if existing.is_none() {
        let others: i64 = tx
            .query_row(
                "SELECT COUNT(DISTINCT challenge_id) FROM config_slot
                 WHERE account_id = ?1 AND challenge_id != ?2",
                params![account_id, challenge_id],
                |r| r.get(0),
            )
            .map_err(ApiError::internal)?;
        if others >= Limits::of(tx, account_id)?.challenges {
            return Err(ApiError::new(
                StatusCode::CONFLICT,
                "too_many_challenges",
                "Your account can't hold another challenge. This one stays on this device.",
            ));
        }
    }
    tx.execute(
        "INSERT INTO config_slot (account_id, slot, challenge_id, updated_at_epoch, device_id,
                                  payload, sync_conflict)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(account_id, slot, challenge_id) DO UPDATE SET
             updated_at_epoch = excluded.updated_at_epoch,
             device_id = excluded.device_id,
             payload = excluded.payload,
             sync_conflict = excluded.sync_conflict",
        params![
            account_id,
            slot,
            challenge_id,
            stamp.0,
            stamp.1,
            payload,
            sync_conflict as i64
        ],
    )
    .map_err(ApiError::internal)?;
    Ok(())
}

/// Builds the account's canonical config block from the active challenge's
/// stored slots (the winner of any conflict).
fn load_config_block(
    tx: &Transaction,
    account_id: i64,
    active_id: Option<&str>,
) -> Result<ConfigBlock, ApiError> {
    let Some(active) = active_id else {
        return Ok(ConfigBlock::default());
    };
    Ok(ConfigBlock {
        challenge: load_slot::<ConfigChallengeSlot>(tx, account_id, "challenge", active)?,
        presets: load_slot::<ConfigPresetsSlot>(tx, account_id, "presets", active)?,
        extras: load_slot::<ConfigExtrasSlot>(tx, account_id, "extras", active)?,
    })
}

fn load_slot<T: serde::de::DeserializeOwned>(
    tx: &Transaction,
    account_id: i64,
    slot: &str,
    challenge_id: &str,
) -> Result<Option<T>, ApiError> {
    let payload: Option<String> = tx
        .query_row(
            "SELECT payload FROM config_slot
             WHERE account_id = ?1 AND slot = ?2 AND challenge_id = ?3",
            params![account_id, slot, challenge_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(ApiError::internal)?;
    match payload {
        Some(p) => Ok(Some(serde_json::from_str(&p).map_err(ApiError::internal)?)),
        None => Ok(None),
    }
}

fn to_json<T: Serialize>(value: &T) -> Result<String, ApiError> {
    serde_json::to_string(value).map_err(ApiError::internal)
}
