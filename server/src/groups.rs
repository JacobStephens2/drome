//! Friend groups (docs/PHASE2.md "Groups"). All routes here are behind the
//! auth + entitlement middleware (see `build_router`), so every handler has an
//! authenticated `Account` and an entitled caller.
//!
//! PRIVACY IS THE HARD CONSTRAINT. The group surface exposes ONLY each
//! member's chosen display name, day index, current run, today's per-task
//! done/not-done booleans, and a single done/not for this week's extra. It
//! NEVER exposes progress photos or refs, workout/reading notes, the diet
//! description, water amounts, event details, anything about resets/archived
//! challenges, or the weekly extra's name/id. Every response below is a
//! hand-built minimal DTO — never a passthrough of an internal row — and the
//! per-member day-state is derived through the shared core projection
//! (`drome_core::project_group_presence`, see `presence.rs`), which returns only
//! safe primitives.
//!
//! A caller who is not a member of a group gets a 404 for it (same as a group
//! that does not exist), so group membership is never probeable.
//!
//! Two additions for Drome in the browser (docs/WEB.md) keep to the same rule.
//! The invite page tells the holder of a code the group's name, who invited
//! them and how many people are in. Someone waiting for a seat is not a
//! member: the group learns only how many are waiting, and they learn nothing
//! about the group they didn't already know from the invite.

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::{Extension, Json};
use drome_core::GroupPresence;
use rand::RngCore;
use rusqlite::{params, Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::auth::Account;
use crate::error::ApiError;
use crate::group_pass::GroupPass;
use crate::presence::{member_presence, Version};
use crate::{counts, seasons, AppState};

const MAX_NAME_LEN: usize = 60;
const MAX_DISPLAY_NAME_LEN: usize = 40;
const INVITE_CODE_LEN: usize = 8;
/// Unambiguous invite-code alphabet: no 0/O or 1/I. 32 symbols divides 256
/// evenly, so `byte % 32` draws each symbol without modulo bias.
const INVITE_ALPHABET: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
/// A member can nudge the same peer in the same group at most once per this
/// window, so a nudge can't be spammed.
const NUDGE_COOLDOWN_SECS: i64 = 300;

// ---------------------------------------------------------------------------
// POST /v1/groups  — create a group, creator auto-joins
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
pub struct CreateGroupRequest {
    pub name: String,
    pub display_name: String,
    /// A season id that is open right now (docs/WEB.md "Seasons").
    #[serde(default)]
    pub season: Option<String>,
    /// The day everyone starts, YYYY-MM-DD. A season brings its own.
    #[serde(default)]
    pub start_date: Option<String>,
    /// See `JoinGroupRequest::can_wait`. A group made by an app that can't show
    /// people waiting never needs a pass.
    #[serde(default)]
    pub can_wait: bool,
}

pub async fn create_group(
    State(state): State<AppState>,
    Extension(account): Extension<Account>,
    Json(req): Json<CreateGroupRequest>,
) -> Result<Json<Value>, ApiError> {
    let name = validate_field(&req.name, MAX_NAME_LEN, "name")?;
    let display_name = validate_field(&req.display_name, MAX_DISPLAY_NAME_LEN, "display_name")?;
    let (season, start_date) =
        validate_season(&state, req.season.as_deref(), req.start_date.as_deref())?;
    let now = state.now_epoch();

    let mut conn = state.db.lock().map_err(|_| ApiError::internal("db lock"))?;
    let tx = conn.transaction().map_err(ApiError::internal)?;
    let id = new_group_id();
    let invite_code = unique_invite_code(&tx)?;
    tx.execute(
        "INSERT INTO groups (id, name, invite_code, created_by_account, created_at_epoch,
                             season, start_date, pass_required)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        params![
            id,
            name,
            invite_code,
            account.id,
            now,
            season,
            start_date,
            state.group_pass.enabled() && req.can_wait
        ],
    )
    .map_err(ApiError::internal)?;
    tx.execute(
        "INSERT INTO membership (account_id, group_id, joined_at_epoch, display_name, member_handle)
         VALUES (?1, ?2, ?3, ?4, ?5)",
        params![
            account.id,
            id,
            now,
            display_name,
            crate::db::random_member_handle()
        ],
    )
    .map_err(ApiError::internal)?;
    tx.commit().map_err(ApiError::internal)?;

    Ok(Json(json!({
        "id": id,
        "name": name,
        "invite_code": invite_code,
        "season": season,
        "start_date": start_date,
    })))
}

/// A season must be on the list AND open, and always starts on its own date. A
/// group without one may still agree on a start date.
fn validate_season(
    state: &AppState,
    season: Option<&str>,
    start_date: Option<&str>,
) -> Result<(Option<&'static str>, Option<String>), ApiError> {
    if let Some(date) = start_date {
        drome_core::time::parse_date(date)?;
    }
    let Some(id) = season else {
        return Ok((None, start_date.map(str::to_owned)));
    };
    let season = seasons::find(id)
        .filter(|s| state.season_is_open(s.id))
        .ok_or_else(|| ApiError::bad_request("that season isn't open"))?;
    if start_date.is_some_and(|date| date != season.start_date) {
        return Err(ApiError::bad_request(
            "start_date doesn't match the season's start",
        ));
    }
    Ok((Some(season.id), Some(season.start_date.to_owned())))
}

// ---------------------------------------------------------------------------
// POST /v1/groups/join  — join by invite code (idempotent)
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
pub struct JoinGroupRequest {
    pub invite_code: String,
    pub display_name: String,
    /// The app knows what `status: "waiting"` means. One that doesn't would
    /// show the group as joined, so it gets a 409 `group_full` instead.
    #[serde(default)]
    pub can_wait: bool,
}

pub async fn join_group(
    State(state): State<AppState>,
    Extension(account): Extension<Account>,
    Json(req): Json<JoinGroupRequest>,
) -> Result<Json<Value>, ApiError> {
    let display_name = validate_field(&req.display_name, MAX_DISPLAY_NAME_LEN, "display_name")?;
    let code = normalize_code(&req.invite_code);
    let now = state.now_epoch();

    let mut conn = state.db.lock().map_err(|_| ApiError::internal("db lock"))?;
    let tx = conn.transaction().map_err(ApiError::internal)?;
    let group: Option<(String, String, Option<String>, Option<String>)> = tx
        .query_row(
            "SELECT id, name, season, start_date FROM groups WHERE invite_code = ?1",
            params![code],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()
        .map_err(ApiError::internal)?;
    // An invalid code is a plain 404 — no "code exists but ..." signal.
    let Some((id, name, season, start_date)) = group else {
        return Err(ApiError::not_found("no group with that invite code"));
    };

    // Idempotent: re-joining updates the caller's display name and changes
    // nothing else — not a member's handle, not a waiting person's turn.
    let mut is_member = tx
        .execute(
            "UPDATE membership SET display_name = ?3 WHERE account_id = ?1 AND group_id = ?2",
            params![account.id, id, display_name],
        )
        .map_err(ApiError::internal)?
        == 1;
    if !is_member {
        let was_waiting = tx
            .execute(
                "UPDATE group_waiting SET display_name = ?3
                 WHERE account_id = ?1 AND group_id = ?2",
                params![account.id, id, display_name],
            )
            .map_err(ApiError::internal)?
            == 1;
        if !was_waiting {
            // Everyone joins at the end of the line and seats are handed out
            // from the front, so nobody can overtake someone already waiting.
            tx.execute(
                "INSERT INTO group_waiting (account_id, group_id, joined_at_epoch, display_name)
                 VALUES (?1, ?2, ?3, ?4)",
                params![account.id, id, now, display_name],
            )
            .map_err(ApiError::internal)?;
            counts::add_one(&tx, counts::JOIN, now)?;
        }
        admit_waiting(&tx, &id, &state.group_pass)?;
        is_member = self::is_member(&tx, account.id, &id)?;
        if !is_member && !req.can_wait {
            // Dropping the transaction stores nothing and counts nothing. A
            // place in line taken in another app stays as it was.
            return Err(ApiError::new(
                StatusCode::CONFLICT,
                "group_full",
                "This group is full right now. Open the invite link in your browser to wait \
                 for the next free place. Your own days carry on either way.",
            ));
        }
    }
    tx.commit().map_err(ApiError::internal)?;

    Ok(Json(json!({
        "id": id,
        "name": name,
        "invite_code": code,
        "season": season,
        "start_date": start_date,
        "status": if is_member { "member" } else { "waiting" },
    })))
}

/// Gives every free seat in the group to whoever has waited longest. Call it
/// whenever a seat may have opened, inside the transaction that opened it.
pub(crate) fn admit_waiting(
    conn: &Connection,
    group_id: &str,
    pass: &GroupPass,
) -> Result<(), ApiError> {
    // An older server, running for a while after a rollback, may have let some
    // of them in without knowing about the line.
    conn.execute(
        "DELETE FROM group_waiting WHERE group_id = ?1
           AND account_id IN (SELECT account_id FROM membership WHERE group_id = ?1)",
        params![group_id],
    )
    .map_err(ApiError::internal)?;
    let free = seat_count(conn, group_id, pass)?.map_or(0, |g| g.seats - g.members);
    if free <= 0 {
        return Ok(());
    }
    let next: Vec<(i64, i64, i64, String)> = {
        let mut stmt = conn
            .prepare(
                "SELECT id, account_id, joined_at_epoch, display_name FROM group_waiting
                 WHERE group_id = ?1 ORDER BY id LIMIT ?2",
            )
            .map_err(ApiError::internal)?;
        let rows = stmt
            .query_map(params![group_id, free], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
            })
            .map_err(ApiError::internal)?;
        rows.collect::<rusqlite::Result<_>>()
            .map_err(ApiError::internal)?
    };
    for (waiting_id, account_id, joined_at, display_name) in next {
        conn.execute(
            "INSERT OR IGNORE INTO membership (account_id, group_id, joined_at_epoch,
                                               display_name, member_handle)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![
                account_id,
                group_id,
                joined_at,
                display_name,
                crate::db::random_member_handle()
            ],
        )
        .map_err(ApiError::internal)?;
        conn.execute(
            "DELETE FROM group_waiting WHERE id = ?1",
            params![waiting_id],
        )
        .map_err(ApiError::internal)?;
    }
    Ok(())
}

/// Settles every group at startup: the pass may have been switched off, or
/// its rules changed, while people were waiting. Each group on its own, so one
/// that can't be settled holds up no other; returns the last error.
pub fn admit_all_waiting(conn: &mut Connection, pass: &GroupPass) -> Result<(), ApiError> {
    conn.execute(
        "DELETE FROM group_waiting WHERE group_id NOT IN (SELECT id FROM groups)",
        [],
    )
    .map_err(ApiError::internal)?;
    let groups: Vec<String> = {
        let mut stmt = conn
            .prepare("SELECT DISTINCT group_id FROM group_waiting")
            .map_err(ApiError::internal)?;
        let rows = stmt
            .query_map([], |r| r.get(0))
            .map_err(ApiError::internal)?;
        rows.collect::<rusqlite::Result<_>>()
            .map_err(ApiError::internal)?
    };
    let mut outcome = Ok(());
    for group_id in groups {
        let tx = conn.transaction().map_err(ApiError::internal)?;
        let settled = admit_waiting(&tx, &group_id, pass)
            .and_then(|()| tx.commit().map_err(ApiError::internal));
        if settled.is_err() {
            outcome = settled;
        }
    }
    outcome
}

/// Moves every place `from` has in a group, or in line for one, to `to`, with
/// the organizer role. Where both have one, `to` keeps its own row and name and
/// takes the better place. What is left of `from` is for the caller to delete.
pub(crate) fn move_places(conn: &Connection, from: i64, to: i64) -> Result<(), ApiError> {
    let run = |sql: &str| {
        conn.execute(sql, params![from, to])
            .map(|_| ())
            .map_err(ApiError::internal)
    };
    run("UPDATE groups SET created_by_account = ?2 WHERE created_by_account = ?1")?;
    run("UPDATE membership AS kept
         SET joined_at_epoch = MIN(kept.joined_at_epoch, moved.joined_at_epoch)
         FROM membership AS moved
         WHERE kept.account_id = ?2 AND moved.account_id = ?1
           AND moved.group_id = kept.group_id")?;
    // Ignored: the groups `to` is already in. A seat beats a place in line, but
    // keeps the name `to` chose there.
    run("UPDATE OR IGNORE membership
         SET account_id = ?2,
             display_name = COALESCE(
                 (SELECT w.display_name FROM group_waiting w
                  WHERE w.account_id = ?2 AND w.group_id = membership.group_id),
                 display_name)
         WHERE account_id = ?1")?;
    run("DELETE FROM group_waiting
         WHERE account_id IN (?1, ?2)
           AND group_id IN (SELECT group_id FROM membership WHERE account_id = ?2)")?;

    // Both in line for the same group: the earlier of the two places.
    type Pair = (i64, i64, i64);
    let both: Vec<Pair> = {
        let mut stmt = conn
            .prepare(
                "SELECT moved.id, kept.id, MIN(moved.joined_at_epoch, kept.joined_at_epoch)
                 FROM group_waiting moved
                 JOIN group_waiting kept ON kept.group_id = moved.group_id
                 WHERE moved.account_id = ?1 AND kept.account_id = ?2",
            )
            .map_err(ApiError::internal)?;
        let rows = stmt
            .query_map(params![from, to], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .map_err(ApiError::internal)?;
        rows.collect::<rusqlite::Result<_>>()
            .map_err(ApiError::internal)?
    };
    for (moved_id, kept_id, joined_at) in both {
        conn.execute("DELETE FROM group_waiting WHERE id = ?1", params![moved_id])
            .map_err(ApiError::internal)?;
        conn.execute(
            "UPDATE group_waiting SET id = ?1, joined_at_epoch = ?2 WHERE id = ?3",
            params![moved_id.min(kept_id), joined_at, kept_id],
        )
        .map_err(ApiError::internal)?;
    }
    run("UPDATE group_waiting SET account_id = ?2 WHERE account_id = ?1")?;

    run("DELETE FROM nudge
         WHERE (from_account = ?1 AND to_account = ?2)
            OR (from_account = ?2 AND to_account = ?1)")?;
    run("UPDATE nudge SET from_account = ?2 WHERE from_account = ?1")?;
    run("UPDATE nudge SET to_account = ?2 WHERE to_account = ?1")
}

struct SeatCount {
    members: i64,
    waiting: i64,
    seats: i64,
    paid: bool,
    /// The group must pay to go past its free seats.
    pass_needed: bool,
}

/// None when the group doesn't exist.
fn seat_count(
    conn: &Connection,
    group_id: &str,
    pass: &GroupPass,
) -> Result<Option<SeatCount>, ApiError> {
    conn.query_row(
        "SELECT (SELECT COUNT(*) FROM membership m WHERE m.group_id = g.id),
                (SELECT COUNT(*) FROM group_waiting w WHERE w.group_id = g.id),
                g.pass_required, g.pass_paid_at_epoch IS NOT NULL
         FROM groups g WHERE g.id = ?1",
        params![group_id],
        |r| {
            let (pass_required, paid) = (r.get(2)?, r.get(3)?);
            Ok(SeatCount {
                members: r.get(0)?,
                waiting: r.get(1)?,
                seats: pass.seats(pass_required, paid),
                paid,
                pass_needed: pass.needed(pass_required, paid),
            })
        },
    )
    .optional()
    .map_err(ApiError::internal)
}

// ---------------------------------------------------------------------------
// POST /v1/invites  — what the invite page shows, no sign-in
// ---------------------------------------------------------------------------

/// The code travels in the body because a path ends up in the web server's
/// access log, and the code is all it takes to join.
#[derive(Debug, Deserialize)]
pub struct InviteRequest {
    pub code: String,
}

/// Everything here is told to anyone holding the code, so it stays exactly
/// this short: no ids, no members, no days, not even whether a pass is paid.
pub async fn invite(
    State(state): State<AppState>,
    Json(req): Json<InviteRequest>,
) -> Result<Json<Value>, ApiError> {
    let code = normalize_code(&req.code);
    let now = state.now_epoch();
    let conn = state.db.lock().map_err(|_| ApiError::internal("db lock"))?;
    type Invite = (
        String,
        String,
        Option<String>,
        Option<String>,
        Option<String>,
    );
    let found: Option<Invite> = conn
        .query_row(
            "SELECT g.id, g.name, g.season, g.start_date,
                    (SELECT m.display_name FROM membership m
                     WHERE m.group_id = g.id AND m.account_id = g.created_by_account)
             FROM groups g WHERE g.invite_code = ?1",
            params![code],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        )
        .optional()
        .map_err(ApiError::internal)?;
    let Some((id, name, season, start_date, organizer_name)) = found else {
        return Err(ApiError::not_found("no group with that invite code"));
    };
    let seats = seat_count(&conn, &id, &state.group_pass)?
        .ok_or_else(|| ApiError::internal("group vanished under the lock"))?;
    counts::add_one(&conn, counts::LINK_OPEN, now)?;
    Ok(Json(json!({
        "group_name": name,
        "organizer_name": organizer_name,
        "member_count": seats.members,
        "season": season,
        "start_date": start_date,
        "full": seats.members >= seats.seats,
    })))
}

// ---------------------------------------------------------------------------
// GET /v1/groups  — my groups
// ---------------------------------------------------------------------------

pub async fn list_groups(
    State(state): State<AppState>,
    Extension(account): Extension<Account>,
) -> Result<Json<Value>, ApiError> {
    let conn = state.db.lock().map_err(|_| ApiError::internal("db lock"))?;
    let mut stmt = conn
        .prepare(
            "SELECT g.id, g.name, g.invite_code, m.display_name,
                    (SELECT COUNT(*) FROM membership m2 WHERE m2.group_id = g.id),
                    g.season, g.start_date
             FROM membership m
             JOIN groups g ON g.id = m.group_id
             WHERE m.account_id = ?1
             ORDER BY m.joined_at_epoch, g.id",
        )
        .map_err(ApiError::internal)?;
    let rows = stmt
        .query_map(params![account.id], |r| {
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "name": r.get::<_, String>(1)?,
                "invite_code": r.get::<_, String>(2)?,
                "my_display_name": r.get::<_, Option<String>>(3)?,
                "member_count": r.get::<_, i64>(4)?,
                "season": r.get::<_, Option<String>>(5)?,
                "start_date": r.get::<_, Option<String>>(6)?,
            }))
        })
        .map_err(ApiError::internal)?;
    let mut groups = Vec::new();
    for row in rows {
        groups.push(row.map_err(ApiError::internal)?);
    }
    drop(stmt);

    // Groups the caller is waiting to get into. A list of its own, so an app
    // that has never heard of waiting doesn't show a group it can't open.
    let mut stmt = conn
        .prepare(
            "SELECT g.id, g.name, g.invite_code, w.display_name, g.season, g.start_date
             FROM group_waiting w
             JOIN groups g ON g.id = w.group_id
             WHERE w.account_id = ?1
             ORDER BY w.id",
        )
        .map_err(ApiError::internal)?;
    let rows = stmt
        .query_map(params![account.id], |r| {
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "name": r.get::<_, String>(1)?,
                "invite_code": r.get::<_, String>(2)?,
                "my_display_name": r.get::<_, String>(3)?,
                "season": r.get::<_, Option<String>>(4)?,
                "start_date": r.get::<_, Option<String>>(5)?,
            }))
        })
        .map_err(ApiError::internal)?;
    let waiting: Vec<Value> = rows
        .collect::<rusqlite::Result<_>>()
        .map_err(ApiError::internal)?;
    Ok(Json(json!({ "groups": groups, "waiting": waiting })))
}

// ---------------------------------------------------------------------------
// GET /v1/groups/:id  — members' minimal day-state DTOs
// ---------------------------------------------------------------------------

pub async fn get_group(
    State(state): State<AppState>,
    Extension(account): Extension<Account>,
    Path(group_id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let now = state.now_epoch();
    let (mut group, members) = {
        let conn = state.db.lock().map_err(|_| ApiError::internal("db lock"))?;
        // Non-member (or nonexistent group) -> 404, no existence leak.
        require_membership(&conn, account.id, &group_id)?;
        let seats = seat_count(&conn, &group_id, &state.group_pass)?
            .ok_or_else(|| ApiError::not_found("group not found"))?;
        let group = conn
            .query_row(
                "SELECT name, invite_code, season, start_date, created_by_account
                 FROM groups WHERE id = ?1",
                params![group_id],
                |r| {
                    Ok(json!({
                        "id": group_id,
                        "name": r.get::<_, String>(0)?,
                        "invite_code": r.get::<_, String>(1)?,
                        "season": r.get::<_, Option<String>>(2)?,
                        "start_date": r.get::<_, Option<String>>(3)?,
                        "is_organizer": r.get::<_, i64>(4)? == account.id,
                        "pass": {
                            "active": seats.paid,
                            "needed": seats.pass_needed,
                            "waiting_count": seats.waiting,
                        },
                    }))
                },
            )
            .map_err(ApiError::internal)?;
        (group, load_members(&conn, &group_id)?)
    }; // Lock dropped: `member_presence` takes it again only for what it must read.

    let mut dtos = Vec::with_capacity(members.len());
    for member in members {
        // No active challenge synced -> inactive, no day fields.
        let presence = match member.version {
            Some(version) => member_presence(&state, member.account_id, version, now).await?,
            None => None,
        };
        dtos.push(member_dto(
            &member.handle,
            &member.display_name,
            // Lets the client mark "you" WITHOUT ever seeing the global account
            // id — the id is never on the wire.
            member.account_id == account.id,
            presence.as_ref(),
        ));
    }
    group["members"] = Value::Array(dtos);
    Ok(Json(group))
}

struct Member {
    account_id: i64,
    handle: String,
    display_name: String,
    /// None without an active challenge.
    version: Option<Version>,
}

fn load_members(conn: &Connection, group_id: &str) -> Result<Vec<Member>, ApiError> {
    let mut stmt = conn
        .prepare(
            "SELECT m.account_id, m.member_handle, COALESCE(m.display_name, ''),
                    a.active_challenge_id, a.next_server_seq,
                    c.updated_at_epoch, c.device_id, x.updated_at_epoch, x.device_id
             FROM membership m
             JOIN account a ON a.id = m.account_id
             LEFT JOIN config_slot c ON c.account_id = a.id AND c.slot = 'challenge'
                                    AND c.challenge_id = a.active_challenge_id
             LEFT JOIN config_slot x ON x.account_id = a.id AND x.slot = 'extras'
                                    AND x.challenge_id = a.active_challenge_id
             WHERE m.group_id = ?1 ORDER BY m.joined_at_epoch, m.rowid",
        )
        .map_err(ApiError::internal)?;
    let rows = stmt
        .query_map(params![group_id], |r| {
            let version = match r.get(3)? {
                Some(challenge_id) => Some(Version {
                    challenge_id,
                    next_server_seq: r.get(4)?,
                    challenge_stamp: (r.get(5)?, r.get(6)?),
                    extras_stamp: (r.get(7)?, r.get(8)?),
                }),
                None => None,
            };
            Ok(Member {
                account_id: r.get(0)?,
                handle: r.get(1)?,
                display_name: r.get(2)?,
                version,
            })
        })
        .map_err(ApiError::internal)?;
    rows.collect::<rusqlite::Result<_>>()
        .map_err(ApiError::internal)
}

/// Builds ONE member's minimal, privacy-safe DTO: exactly `{ member_handle,
/// display_name, is_self, is_active, [day_index, current_run, tasks{7 bools},
/// weekly_extra_done] }`. The identifier is the opaque per-group
/// `member_handle` — NEVER the global account id, which would let a co-present
/// observer correlate the same person across groups.
fn member_dto(
    handle: &str,
    display_name: &str,
    is_self: bool,
    presence: Option<&GroupPresence>,
) -> Value {
    let Some(p) = presence else {
        return json!({
            "member_handle": handle,
            "display_name": display_name,
            "is_self": is_self,
            "is_active": false,
        });
    };
    json!({
        "member_handle": handle,
        "display_name": display_name,
        "is_self": is_self,
        "is_active": true,
        "day_index": p.day_index,
        "current_run": p.current_run,
        "tasks": {
            "water": p.water,
            "outdoor_workout": p.outdoor_workout,
            "second_workout": p.second_workout,
            "reading": p.reading,
            "diet": p.diet,
            "no_junk": p.no_junk,
            "photo": p.photo,
        },
        "weekly_extra_done": p.weekly_extra_done,
    })
}

// ---------------------------------------------------------------------------
// POST /v1/groups/:id/leave
// ---------------------------------------------------------------------------

pub async fn leave_group(
    State(state): State<AppState>,
    Extension(account): Extension<Account>,
    Path(group_id): Path<String>,
) -> Result<StatusCode, ApiError> {
    let mut conn = state.db.lock().map_err(|_| ApiError::internal("db lock"))?;
    let tx = conn.transaction().map_err(ApiError::internal)?;
    // Someone still waiting can change their mind too.
    let stopped_waiting = tx
        .execute(
            "DELETE FROM group_waiting WHERE account_id = ?1 AND group_id = ?2",
            params![account.id, group_id],
        )
        .map_err(ApiError::internal)?
        == 1;
    if stopped_waiting {
        tx.commit().map_err(ApiError::internal)?;
        return Ok(StatusCode::NO_CONTENT);
    }
    require_membership(&tx, account.id, &group_id)?;

    tx.execute(
        "DELETE FROM membership WHERE account_id = ?1 AND group_id = ?2",
        params![account.id, group_id],
    )
    .map_err(ApiError::internal)?;
    // Drop my nudges in this group (both directions) — I'm no longer here.
    tx.execute(
        "DELETE FROM nudge WHERE group_id = ?1 AND (from_account = ?2 OR to_account = ?2)",
        params![group_id, account.id],
    )
    .map_err(ApiError::internal)?;

    // My seat goes to whoever has waited longest.
    admit_waiting(&tx, &group_id, &state.group_pass)?;

    let remaining: i64 = tx
        .query_row(
            "SELECT COUNT(*) FROM membership WHERE group_id = ?1",
            params![group_id],
            |r| r.get(0),
        )
        .map_err(ApiError::internal)?;
    if remaining == 0 {
        // Last member out: the group (and any lingering nudges) is deleted.
        tx.execute("DELETE FROM nudge WHERE group_id = ?1", params![group_id])
            .map_err(ApiError::internal)?;
        tx.execute("DELETE FROM groups WHERE id = ?1", params![group_id])
            .map_err(ApiError::internal)?;
    } else {
        // If I was the organizer, the group still needs someone who can be:
        // otherwise nobody could ever let the waiting people in.
        tx.execute(crate::db::REASSIGN_ABSENT_ORGANIZERS_SQL, [])
            .map_err(ApiError::internal)?;
    }
    tx.commit().map_err(ApiError::internal)?;
    Ok(StatusCode::NO_CONTENT)
}

// ---------------------------------------------------------------------------
// POST /v1/groups/:id/nudge  { to_member_handle }
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
pub struct NudgeRequest {
    /// The recipient's opaque per-group handle (from the GET /:id member list).
    /// The global account id is never on the wire, so nudges target this handle
    /// and the server resolves it back to an account WITHIN the group.
    pub to_member_handle: String,
}

pub async fn nudge(
    State(state): State<AppState>,
    Extension(account): Extension<Account>,
    Path(group_id): Path<String>,
    Json(req): Json<NudgeRequest>,
) -> Result<StatusCode, ApiError> {
    let now = state.now_epoch();
    let mut conn = state.db.lock().map_err(|_| ApiError::internal("db lock"))?;
    let tx = conn.transaction().map_err(ApiError::internal)?;
    // Sender must be a member -> else 404 (no existence leak). This is checked
    // BEFORE any other validation so a non-member learns nothing about the
    // group, not even that their request was otherwise malformed.
    require_membership(&tx, account.id, &group_id)?;
    // Resolve the opaque handle to an account WITHIN this group. An unknown
    // handle -> 404 (same as a non-member; reveals nothing). This scoping also
    // means a handle only nudges inside the group it belongs to.
    let to_account: Option<i64> = tx
        .query_row(
            "SELECT account_id FROM membership WHERE group_id = ?1 AND member_handle = ?2",
            params![group_id, req.to_member_handle],
            |r| r.get(0),
        )
        .optional()
        .map_err(ApiError::internal)?;
    let Some(to_account) = to_account else {
        return Err(ApiError::not_found("no such group member"));
    };
    if to_account == account.id {
        return Err(ApiError::bad_request("cannot nudge yourself"));
    }

    // Rate limit: one nudge per (from, to, group) per NUDGE_COOLDOWN_SECS.
    let last: Option<i64> = tx
        .query_row(
            "SELECT MAX(created_at_epoch) FROM nudge
             WHERE group_id = ?1 AND from_account = ?2 AND to_account = ?3",
            params![group_id, account.id, to_account],
            |r| r.get(0),
        )
        .map_err(ApiError::internal)?;
    if let Some(t) = last {
        if now - t < NUDGE_COOLDOWN_SECS {
            return Err(ApiError::too_many_requests(
                "you nudged them recently — give it a few minutes",
            ));
        }
    }

    tx.execute(
        "INSERT INTO nudge (group_id, from_account, to_account, created_at_epoch, seen)
         VALUES (?1, ?2, ?3, ?4, 0)",
        params![group_id, account.id, to_account, now],
    )
    .map_err(ApiError::internal)?;
    tx.commit().map_err(ApiError::internal)?;
    Ok(StatusCode::NO_CONTENT)
}

// ---------------------------------------------------------------------------
// GET /v1/nudges  — deliver pending nudges once, then mark them seen
// ---------------------------------------------------------------------------

pub async fn get_nudges(
    State(state): State<AppState>,
    Extension(account): Extension<Account>,
) -> Result<Json<Value>, ApiError> {
    let mut conn = state.db.lock().map_err(|_| ApiError::internal("db lock"))?;
    let tx = conn.transaction().map_err(ApiError::internal)?;

    let mut nudges = Vec::new();
    {
        let mut stmt = tx
            .prepare(
                // The sender's display name is per-group (membership row); the
                // group name comes from the group. Content-free by design.
                "SELECT COALESCE(m.display_name, 'A groupmate'), g.name
                 FROM nudge n
                 JOIN groups g ON g.id = n.group_id
                 LEFT JOIN membership m
                        ON m.group_id = n.group_id AND m.account_id = n.from_account
                 WHERE n.to_account = ?1 AND n.seen = 0
                 ORDER BY n.created_at_epoch, n.id",
            )
            .map_err(ApiError::internal)?;
        let rows = stmt
            .query_map(params![account.id], |r| {
                Ok(json!({
                    "from_display_name": r.get::<_, String>(0)?,
                    "group_name": r.get::<_, String>(1)?,
                }))
            })
            .map_err(ApiError::internal)?;
        for row in rows {
            nudges.push(row.map_err(ApiError::internal)?);
        }
    }

    // Deliver-once: mark exactly the pending set seen (same transaction, so the
    // set can't change between the read and this write).
    tx.execute(
        "UPDATE nudge SET seen = 1 WHERE to_account = ?1 AND seen = 0",
        params![account.id],
    )
    .map_err(ApiError::internal)?;
    tx.commit().map_err(ApiError::internal)?;

    Ok(Json(json!({ "nudges": nudges })))
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

/// 404 unless `account_id` is a member of `group_id`. This is the ONE check
/// that keeps a non-member from learning a group exists (same 404 as a
/// nonexistent group).
pub(crate) fn require_membership(
    conn: &Connection,
    account_id: i64,
    group_id: &str,
) -> Result<(), ApiError> {
    if is_member(conn, account_id, group_id)? {
        Ok(())
    } else {
        Err(ApiError::not_found("group not found"))
    }
}

fn is_member(conn: &Connection, account_id: i64, group_id: &str) -> Result<bool, ApiError> {
    conn.query_row(
        "SELECT COUNT(*) > 0 FROM membership WHERE account_id = ?1 AND group_id = ?2",
        params![account_id, group_id],
        |r| r.get(0),
    )
    .map_err(ApiError::internal)
}

fn validate_field(value: &str, max_len: usize, what: &'static str) -> Result<String, ApiError> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err(ApiError::bad_request(format!("{what} must not be empty")));
    }
    if trimmed.chars().count() > max_len {
        return Err(ApiError::bad_request(format!(
            "{what} must be at most {max_len} characters"
        )));
    }
    Ok(trimmed.to_owned())
}

/// Normalizes a submitted invite code: trim, uppercase (codes are drawn from an
/// uppercase alphabet, so entry is case-insensitive).
fn normalize_code(code: &str) -> String {
    code.trim().to_uppercase()
}

/// A random 128-bit group id, hex-encoded.
fn new_group_id() -> String {
    let mut bytes = [0u8; 16];
    rand::thread_rng().fill_bytes(&mut bytes);
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        s.push(char::from_digit((b >> 4) as u32, 16).unwrap());
        s.push(char::from_digit((b & 0xf) as u32, 16).unwrap());
    }
    s
}

/// A fresh unambiguous invite code that is not already taken. Retries on the
/// (astronomically rare) collision; bails after a bounded number of attempts
/// rather than looping forever.
fn unique_invite_code(conn: &Connection) -> Result<String, ApiError> {
    for _ in 0..16 {
        let code = random_invite_code();
        let taken: bool = conn
            .query_row(
                "SELECT COUNT(*) > 0 FROM groups WHERE invite_code = ?1",
                params![code],
                |r| r.get(0),
            )
            .map_err(ApiError::internal)?;
        if !taken {
            return Ok(code);
        }
    }
    Err(ApiError::internal(
        "could not allocate a unique invite code",
    ))
}

fn random_invite_code() -> String {
    let mut bytes = [0u8; INVITE_CODE_LEN];
    rand::thread_rng().fill_bytes(&mut bytes);
    bytes
        .iter()
        .map(|b| INVITE_ALPHABET[(*b as usize) % INVITE_ALPHABET.len()] as char)
        .collect()
}
