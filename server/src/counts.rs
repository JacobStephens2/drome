//! Daily totals (docs/WEB.md "Counts"): one number per day and event name.
//! There is no identifier here to store or to log, and there must never be one.

use axum::extract::State;
use axum::http::StatusCode;
use axum::Json;
use rusqlite::{params, Connection};
use serde::Deserialize;

use crate::error::ApiError;
use crate::AppState;

/// Counted by the server itself when an invite is opened.
pub const LINK_OPEN: &str = "link_open";
/// Counted by the server itself when someone joins a group.
pub const JOIN: &str = "join";

/// The names a client may report. Everything else is refused, the two
/// server-side names included.
const CLIENT_EVENTS: &[&str] = &["start", "first_log", "day7", "day30", "day75"];

/// Reported with `seconds`, and stored as one of the buckets below.
const DAY1: &str = "day1";

/// Seconds from opening the link to Day 1: upper bound (inclusive) and the
/// stored name.
pub const DAY1_BUCKETS: &[(f64, &str)] = &[
    (5.0, "day1_le5"),
    (10.0, "day1_le10"),
    (20.0, "day1_le20"),
    (60.0, "day1_le60"),
    (f64::INFINITY, "day1_gt60"),
];

#[derive(Debug, Deserialize)]
pub struct CountRequest {
    pub event: String,
    #[serde(default)]
    pub seconds: Option<f64>,
}

/// `POST /v1/count` — add one to today's total for `event`.
pub async fn count(
    State(state): State<AppState>,
    Json(req): Json<CountRequest>,
) -> Result<StatusCode, ApiError> {
    let name = stored_name(&req)?;
    let now = state.now_epoch();
    let conn = state.db.lock().map_err(|_| ApiError::internal("db lock"))?;
    add_one(&conn, name, now)?;
    Ok(StatusCode::NO_CONTENT)
}

fn stored_name(req: &CountRequest) -> Result<&'static str, ApiError> {
    if req.event == DAY1 {
        let seconds = req
            .seconds
            .filter(|s| *s >= 0.0)
            .ok_or_else(|| ApiError::bad_request("day1 needs seconds, zero or more"))?;
        return DAY1_BUCKETS
            .iter()
            .find(|(limit, _)| seconds <= *limit)
            .map(|(_, name)| *name)
            .ok_or_else(|| ApiError::bad_request("seconds out of range"));
    }
    CLIENT_EVENTS
        .iter()
        .find(|name| **name == req.event)
        .copied()
        .ok_or_else(|| ApiError::bad_request("unknown event"))
}

/// Adds one to `event` for the UTC day containing `now_epoch`. `event` is
/// `'static` so that no text from a request can ever be stored.
pub(crate) fn add_one(
    conn: &Connection,
    event: &'static str,
    now_epoch: i64,
) -> Result<(), ApiError> {
    conn.execute(
        "INSERT INTO daily_count (day, event, n) VALUES (date(?1, 'unixepoch'), ?2, 1)
         ON CONFLICT(day, event) DO UPDATE SET n = n + 1",
        params![now_epoch, event],
    )
    .map_err(ApiError::internal)?;
    Ok(())
}
