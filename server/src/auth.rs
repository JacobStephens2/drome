//! Sign-in-with-Apple exchange, opaque bearer sessions (hashed at rest,
//! rotating refresh), and the auth middleware (docs/PHASE2.md "Auth").

use std::net::{IpAddr, SocketAddr};

use axum::extract::{ConnectInfo, Request, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::{Extension, Json};
use rand::{Rng, RngCore};
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::error::ApiError;
use crate::group_pass::GroupPass;
use crate::AppState;

/// Sessions live 30 days; a refresh rotates both tokens and resets the clock.
const SESSION_TTL_SECS: i64 = 30 * 24 * 3_600;
/// Sessions one account keeps, newest first. A guest key opens a new one as
/// often as its holder likes.
const MAX_SESSIONS: i64 = 20;

/// Email OTP limits for code expiry, per-code failures, resend, and the
/// longer per-address failure window (docs/PHASE2.md "Auth").
const EMAIL_CODE_TTL_SECS: i64 = 10 * 60;
const MAX_EMAIL_CODE_ATTEMPTS: i64 = 5;
pub(crate) const EMAIL_CODE_RESEND_COOLDOWN_SECS: i64 = 30;
const MAX_EMAIL_ATTEMPTS: i64 = 8;
pub(crate) const EMAIL_ATTEMPT_WINDOW_SECS: i64 = 15 * 60;
const ACCOUNT_LINK_TTL_SECS: i64 = 5 * 60;

/// A link code is issued only when the session that authenticated the request
/// was created inside this window. Another session on the same account does
/// not qualify.
const RECENT_AUTH_WINDOW_SECS: i64 = 10 * 60;

/// An authenticated account, loaded by the middleware and handed to handlers
/// via `Extension`.
#[derive(Debug, Clone)]
pub struct Account {
    pub id: i64,
    pub apple_sub: String,
    pub email: Option<String>,
}

/// The session row that authenticated this request. Link-code issuance judges
/// this session's creation time, not every session the account holds.
#[derive(Debug, Clone, Copy)]
pub(crate) struct AuthenticatedSession {
    created_at_epoch: i64,
}

#[derive(Debug, Deserialize)]
pub struct AppleAuthRequest {
    /// The identity token from `SignInWithAppleButton`.
    pub identity_token: String,
    /// The RAW nonce the client generated for this Sign-in-with-Apple request
    /// (it handed Apple `sha256(nonce)`, which Apple echoes into the token's
    /// `nonce` claim). The server rebinds the two before issuing a session, so
    /// a captured identity token can't be replayed by anyone who doesn't hold
    /// the raw nonce (docs/PHASE2.md "Auth"). Optional while the SwiftUI SIWA
    /// call is still a later stage; when the token carries a nonce claim it MUST
    /// be supplied and match.
    #[serde(default)]
    pub nonce: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct AuthResponse {
    pub account_id: i64,
    pub access_token: String,
    pub refresh_token: String,
    pub expires_at_epoch: i64,
}

#[derive(Debug, Deserialize)]
pub struct RefreshRequest {
    pub refresh_token: String,
}

#[derive(Debug, Deserialize)]
pub struct DevAuthRequest {
    /// An arbitrary label naming the synthetic account to mint a session for.
    /// The account's `apple_sub` is `"dev:" + account_key`, so it can never
    /// collide with a real Sign-in-with-Apple `sub` (Apple subs are opaque and
    /// never carry that prefix), and two distinct keys are two isolated
    /// accounts.
    pub account_key: String,
}

#[derive(Debug, Deserialize)]
pub struct EmailRequestBody {
    pub email: String,
}

#[derive(Debug, Deserialize)]
pub struct EmailVerifyBody {
    pub email: String,
    pub code: String,
}

#[derive(Debug, Deserialize)]
pub struct AccountLinkRequest {
    pub link_code: String,
    pub email: String,
    pub code: String,
}

#[derive(Debug, Serialize)]
pub struct AccountLinkCodeResponse {
    pub link_code: String,
    pub expires_at_epoch: i64,
}

// --- token helpers ---------------------------------------------------------

/// A fresh 256-bit opaque token, hex-encoded.
fn new_token() -> String {
    let mut bytes = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut bytes);
    to_hex(&bytes)
}

/// SHA-256, hex-encoded — what we persist so a DB leak never yields a usable
/// bearer token.
pub fn hash_token(token: &str) -> String {
    let digest = Sha256::digest(token.as_bytes());
    to_hex(&digest)
}

fn to_hex(bytes: &[u8]) -> String {
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        s.push(char::from_digit((b >> 4) as u32, 16).unwrap());
        s.push(char::from_digit((b & 0xf) as u32, 16).unwrap());
    }
    s
}

/// Binds the client's raw nonce to the identity token's `nonce` claim
/// (docs/PHASE2.md "Auth"): the claim is `sha256(raw)` in hex, exactly what
/// `hash_token` computes. Enforced whenever EITHER side presents a nonce, so a
/// token carrying a nonce claim can never be redeemed without the matching raw
/// value (replay protection), while a legacy token with neither still
/// authenticates. Preimage resistance — not secret comparison — is what makes a
/// stolen token useless, so a plain equality check is sufficient.
fn verify_apple_nonce(raw: Option<&str>, claim: Option<&str>) -> Result<(), ApiError> {
    match (raw, claim) {
        (None, None) => Ok(()),
        (Some(raw), Some(claim)) if hash_token(raw) == claim => Ok(()),
        _ => Err(ApiError::unauthorized(
            "bad_nonce",
            "nonce missing or does not match the identity token",
        )),
    }
}

/// A fresh, uniformly-random six-digit code, zero-padded (`"000000".."999999"`).
fn generate_email_code() -> String {
    let n: u32 = rand::thread_rng().gen_range(0..1_000_000);
    format!("{n:06}")
}

fn generate_link_code() -> String {
    let mut bytes = [0u8; 8];
    rand::thread_rng().fill_bytes(&mut bytes);
    to_hex(&bytes).to_uppercase()
}

/// Normalizes and lightly validates a login email: trimmed, lowercased, exactly
/// one `@`, non-empty local part, a dotted domain, no whitespace, sane length.
/// `None` → a malformed address (a 400, not an account-existence signal: email
/// OTP unifies sign-up and sign-in, so any well-formed address is acceptable —
/// there is no "unknown email" to leak).
fn normalize_email(raw: &str) -> Option<String> {
    let email = raw.trim().to_lowercase();
    if email.len() < 3 || email.len() > 254 || email.contains(char::is_whitespace) {
        return None;
    }
    if email.matches('@').count() != 1 {
        return None;
    }
    let (local, domain) = email.split_once('@')?;
    if local.is_empty() || domain.len() < 3 || !domain.contains('.') {
        return None;
    }
    if domain.starts_with('.') || domain.ends_with('.') || domain.contains("..") {
        return None;
    }
    Some(email)
}

// --- handlers --------------------------------------------------------------

/// `POST /v1/auth/apple` — verify the identity token, upsert the account by
/// `apple_sub`, issue a new session.
pub async fn apple_auth(
    State(state): State<AppState>,
    Json(req): Json<AppleAuthRequest>,
) -> Result<Json<AuthResponse>, ApiError> {
    let identity = state.verifier.verify(&req.identity_token)?;
    // Replay binding: a token minted for a specific nonce can only be redeemed
    // by a caller who also holds the raw nonce (docs/PHASE2.md "Auth").
    verify_apple_nonce(req.nonce.as_deref(), identity.nonce.as_deref())?;
    let now = state.now_epoch();

    let (resp, is_new_account) = {
        let conn = state.db.lock().map_err(|_| ApiError::internal("db lock"))?;
        // Whether this sub already had an account decides if a signup fired: the
        // upsert below can't tell insert from update on its own (ON CONFLICT
        // reports a change either way), so check before writing.
        let is_new_account = !account_exists(&conn, &identity.sub)?;
        // Upsert by apple_sub; keep the latest non-null relay email.
        conn.execute(
            "INSERT INTO account (apple_sub, email, created_at_epoch) VALUES (?1, ?2, ?3)
             ON CONFLICT(apple_sub) DO UPDATE SET email = COALESCE(excluded.email, account.email)",
            params![identity.sub, identity.email, now],
        )
        .map_err(ApiError::internal)?;
        let account_id: i64 = conn
            .query_row(
                "SELECT id FROM account WHERE apple_sub = ?1",
                params![identity.sub],
                |r| r.get(0),
            )
            .map_err(ApiError::internal)?;
        conn.execute(
            "INSERT OR IGNORE INTO account_identity (identity, account_id) VALUES (?1, ?2)",
            params![identity.sub, account_id],
        )
        .map_err(ApiError::internal)?;

        (issue_session(&conn, account_id, now)?, is_new_account)
    };
    // Lock dropped: notify best-effort so a slow/failing email can't stall auth.
    if is_new_account {
        state.notify_signup(identity.email.as_deref());
    }
    Ok(Json(resp))
}

/// True if an account already exists for `apple_sub`. Used by the auth handlers
/// to distinguish a first-time signup (fire the operator notification) from a
/// returning sign-in (upsert reports a change for both, so it can't tell them
/// apart on its own).
fn account_exists(conn: &rusqlite::Connection, apple_sub: &str) -> Result<bool, ApiError> {
    conn.query_row(
        "SELECT 1 FROM account WHERE apple_sub = ?1",
        params![apple_sub],
        |_| Ok(()),
    )
    .optional()
    .map_err(ApiError::internal)
    .map(|r| r.is_some())
}

/// `POST /v1/auth/refresh` — rotate the session (old tokens are invalidated).
pub async fn refresh(
    State(state): State<AppState>,
    Json(req): Json<RefreshRequest>,
) -> Result<Json<AuthResponse>, ApiError> {
    let now = state.now_epoch();
    let refresh_hash = hash_token(&req.refresh_token);
    let conn = state.db.lock().map_err(|_| ApiError::internal("db lock"))?;
    // Gate on expiry exactly like `require_auth` does for the access token
    // (both share `expires_at_epoch`): without this, an EXPIRED refresh token
    // still rotates into a brand-new 30-day session, so the TTL bounds nothing
    // and a single leaked refresh token is a permanent credential. An expired
    // session must force re-authentication, same 401 as an unknown token.
    let session: Option<(i64, i64)> = conn
        .query_row(
            "SELECT id, account_id FROM session
             WHERE refresh_hash = ?1 AND expires_at_epoch > ?2",
            params![refresh_hash, now],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(ApiError::internal)?;
    let Some((session_id, account_id)) = session else {
        return Err(ApiError::unauthorized(
            "bad_refresh",
            "unknown or expired refresh token",
        ));
    };

    // Rotate in place: new hashes, new expiry. The old tokens no longer match.
    let access_token = new_token();
    let refresh_token = new_token();
    let expires_at = now + SESSION_TTL_SECS;
    conn.execute(
        "UPDATE session SET access_hash = ?1, refresh_hash = ?2, expires_at_epoch = ?3
         WHERE id = ?4",
        params![
            hash_token(&access_token),
            hash_token(&refresh_token),
            expires_at,
            session_id
        ],
    )
    .map_err(ApiError::internal)?;

    Ok(Json(AuthResponse {
        account_id,
        access_token,
        refresh_token,
        expires_at_epoch: expires_at,
    }))
}

/// `POST /v1/auth/dev` — **LOCAL DEV ONLY**, mounted only when `DROME_DEV_AUTH=1`
/// (unreachable 404 otherwise; see `build_router`). Mints a normal session for a
/// synthetic account keyed by `account_key` so the iOS client can be exercised
/// end-to-end against a locally-run server WITHOUT a real Sign-in-with-Apple
/// token (Apple tokens can't be minted headlessly). The account is upserted with
/// `apple_sub = "dev:" + account_key`; from there every route treats the session
/// identically to an Apple one because it reuses the exact `issue_session` path.
/// NEVER enable this in production (docs/PHASE2.md "Local dev auth").
pub async fn dev_auth(
    State(state): State<AppState>,
    Json(req): Json<DevAuthRequest>,
) -> Result<Json<AuthResponse>, ApiError> {
    let account_key = req.account_key.trim();
    if account_key.is_empty() {
        return Err(ApiError::bad_request("account_key must be non-empty"));
    }
    let apple_sub = format!("dev:{account_key}");
    let now = state.now_epoch();

    let conn = state.db.lock().map_err(|_| ApiError::internal("db lock"))?;
    // Upsert by apple_sub (idempotent: re-authing the same key reuses its
    // account, like the Apple path). No email for a synthetic account.
    conn.execute(
        "INSERT INTO account (apple_sub, email, created_at_epoch) VALUES (?1, ?2, ?3)
         ON CONFLICT(apple_sub) DO NOTHING",
        params![apple_sub, None::<String>, now],
    )
    .map_err(ApiError::internal)?;
    let account_id: i64 = conn
        .query_row(
            "SELECT id FROM account WHERE apple_sub = ?1",
            params![apple_sub],
            |r| r.get(0),
        )
        .map_err(ApiError::internal)?;
    conn.execute(
        "INSERT OR IGNORE INTO account_identity (identity, account_id) VALUES (?1, ?2)",
        params![apple_sub, account_id],
    )
    .map_err(ApiError::internal)?;

    let resp = issue_session(&conn, account_id, now)?;
    Ok(Json(resp))
}

/// `POST /v1/auth/email/request` — email the caller a six-digit code. Always
/// 204 for a well-formed address (no account-existence signal): the code both
/// creates the account and signs in. The resend wait and attempt budget can
/// suppress delivery even after a code has been consumed. Only the hash is
/// stored, and the sender runs outside the database lock.
pub async fn email_request(
    State(state): State<AppState>,
    Json(req): Json<EmailRequestBody>,
) -> Result<StatusCode, ApiError> {
    let email = normalize_email(&req.email)
        .ok_or_else(|| ApiError::bad_request("enter a valid email address"))?;
    let now = state.now_epoch();

    let code = {
        let mut conn = state.db.lock().map_err(|_| ApiError::internal("db lock"))?;
        let tx = conn.transaction().map_err(ApiError::internal)?;
        let cooling_down: bool = tx
            .query_row(
                "SELECT EXISTS (SELECT 1 FROM email_code_limit
                 WHERE email = ?1 AND resend_after_epoch > ?2)",
                params![email, now],
                |r| r.get(0),
            )
            .map_err(ApiError::internal)?;
        if cooling_down || email_attempts_exhausted(&tx, &email, now)? {
            return Ok(StatusCode::NO_CONTENT);
        }
        tx.execute(
            "DELETE FROM email_code_limit WHERE MAX(resend_after_epoch, window_ends_at_epoch) <= ?1",
            params![now],
        )
        .map_err(ApiError::internal)?;
        let code = generate_email_code();
        tx.execute(
            "INSERT INTO email_code (email, code_hash, expires_at_epoch, attempts, created_at_epoch)
             VALUES (?1, ?2, ?3, 0, ?4)
             ON CONFLICT(email) DO UPDATE SET
                 code_hash = excluded.code_hash,
                 expires_at_epoch = excluded.expires_at_epoch,
                 attempts = 0,
                 created_at_epoch = excluded.created_at_epoch",
            params![email, hash_token(&code), now + EMAIL_CODE_TTL_SECS, now],
        )
        .map_err(ApiError::internal)?;
        tx.execute(
            "INSERT INTO email_code_limit (email, resend_after_epoch) VALUES (?1, ?2)
             ON CONFLICT(email) DO UPDATE SET resend_after_epoch = excluded.resend_after_epoch",
            params![email, now + EMAIL_CODE_RESEND_COOLDOWN_SECS],
        )
        .map_err(ApiError::internal)?;
        tx.commit().map_err(ApiError::internal)?;
        code
    }; // DB lock dropped before the network send below.

    if let Err(err) = state.email_sender.send_login_code(&email, &code) {
        // A failed send must not strand an un-deliverable code: drop it so the
        // user gets a clean "try again" rather than a dead 10-minute window.
        let mut conn = state.db.lock().map_err(|_| ApiError::internal("db lock"))?;
        let tx = conn.transaction().map_err(ApiError::internal)?;
        let removed = tx
            .execute(
                "DELETE FROM email_code WHERE email = ?1 AND created_at_epoch = ?2",
                params![email, now],
            )
            .map_err(ApiError::internal)?;
        if removed > 0 {
            tx.execute(
                "UPDATE email_code_limit SET resend_after_epoch = 0 WHERE email = ?1",
                params![email],
            )
            .map_err(ApiError::internal)?;
        }
        tx.commit().map_err(ApiError::internal)?;
        return Err(err);
    }
    Ok(StatusCode::NO_CONTENT)
}

/// `POST /v1/auth/email/verify` — redeem a six-digit code for a session.
pub async fn email_verify(
    State(state): State<AppState>,
    Json(req): Json<EmailVerifyBody>,
) -> Result<Json<AuthResponse>, ApiError> {
    let email = normalize_email(&req.email)
        .ok_or_else(|| ApiError::bad_request("enter a valid email address"))?;
    let code = req.code.trim();
    if code.is_empty() {
        return Err(ApiError::bad_request("enter the code from your email"));
    }
    let now = state.now_epoch();

    let mut conn = state.db.lock().map_err(|_| ApiError::internal("db lock"))?;
    let tx = conn.transaction().map_err(ApiError::internal)?;
    let tx = redeem_email_code(tx, &email, code, now)?;
    let identity = format!("email:{email}");
    let linked: Option<i64> = tx
        .query_row(
            "SELECT account_id FROM account_identity WHERE identity = ?1",
            params![identity],
            |r| r.get(0),
        )
        .optional()
        .map_err(ApiError::internal)?;
    // Legacy accounts may still be identified by their apple_sub row.
    let is_new_account = linked.is_none() && !account_exists(&tx, &identity)?;
    let account_id = if let Some(account_id) = linked {
        tx.execute(
            "UPDATE account SET email = ?1 WHERE id = ?2",
            params![email, account_id],
        )
        .map_err(ApiError::internal)?;
        account_id
    } else {
        tx.execute(
            "INSERT INTO account (apple_sub, email, created_at_epoch) VALUES (?1, ?2, ?3)
             ON CONFLICT(apple_sub) DO UPDATE SET email = excluded.email",
            params![identity, email, now],
        )
        .map_err(ApiError::internal)?;
        let account_id: i64 = tx
            .query_row(
                "SELECT id FROM account WHERE apple_sub = ?1",
                params![identity],
                |r| r.get(0),
            )
            .map_err(ApiError::internal)?;
        tx.execute(
            "INSERT OR IGNORE INTO account_identity (identity, account_id) VALUES (?1, ?2)",
            params![identity, account_id],
        )
        .map_err(ApiError::internal)?;
        account_id
    };

    let resp = issue_session(&tx, account_id, now)?;
    tx.commit().map_err(ApiError::internal)?;
    // Drop the lock before the best-effort notification (see apple_auth).
    drop(conn);
    if is_new_account {
        state.notify_signup(Some(&email));
    }
    Ok(Json(resp))
}

fn email_attempts_exhausted(conn: &Connection, email: &str, now: i64) -> Result<bool, ApiError> {
    conn.query_row(
        "SELECT EXISTS (SELECT 1 FROM email_code_limit
         WHERE email = ?1 AND window_ends_at_epoch > ?2 AND failed_attempts >= ?3)",
        params![email, now, MAX_EMAIL_ATTEMPTS],
        |row| row.get(0),
    )
    .map_err(ApiError::internal)
}

/// Return the transaction with the code consumed on success. Commit failures
/// here so they count even when the caller has no account changes to save.
fn redeem_email_code<'a>(
    tx: Transaction<'a>,
    email: &str,
    code: &str,
    now: i64,
) -> Result<Transaction<'a>, ApiError> {
    if email_attempts_exhausted(&tx, email, now)? {
        return Err(ApiError::too_many_requests(
            "too many incorrect codes — wait before requesting a new one",
        ));
    }
    let row: Option<(String, i64, i64)> = tx
        .query_row(
            "SELECT code_hash, expires_at_epoch, attempts FROM email_code WHERE email = ?1",
            params![email],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()
        .map_err(ApiError::internal)?;
    let Some((code_hash, expires_at, attempts)) = row else {
        return Err(ApiError::unauthorized(
            "bad_code",
            "that code isn't valid — request a new one",
        ));
    };
    let expired = now >= expires_at;
    let usable = !expired && attempts < MAX_EMAIL_CODE_ATTEMPTS;
    let matches = usable && hash_token(code) == code_hash;
    if matches || !usable || attempts + 1 == MAX_EMAIL_CODE_ATTEMPTS {
        tx.execute("DELETE FROM email_code WHERE email = ?1", params![email])
            .map_err(ApiError::internal)?;
    } else {
        tx.execute(
            "UPDATE email_code SET attempts = attempts + 1 WHERE email = ?1",
            params![email],
        )
        .map_err(ApiError::internal)?;
    }
    if matches {
        return Ok(tx);
    }
    let message = if usable {
        tx.execute(
            "INSERT INTO email_code_limit (email, window_ends_at_epoch, failed_attempts)
             VALUES (?1, ?2, 1)
             ON CONFLICT(email) DO UPDATE SET
                 failed_attempts = CASE WHEN window_ends_at_epoch <= ?3 THEN 1 ELSE failed_attempts + 1 END,
                 window_ends_at_epoch = CASE WHEN window_ends_at_epoch <= ?3 THEN ?2 ELSE window_ends_at_epoch END",
            params![email, now + EMAIL_ATTEMPT_WINDOW_SECS, now],
        )
        .map_err(ApiError::internal)?;
        "incorrect code"
    } else if expired {
        "that code expired — request a new one"
    } else {
        "too many attempts — request a new one"
    };
    tx.commit().map_err(ApiError::internal)?;
    Err(ApiError::unauthorized("bad_code", message))
}

/// Mint a single-use attach code for this account. Only the session that
/// authenticated this request may issue one, and only when that session was
/// created inside the recent-auth window. The plaintext code is returned once
/// and only its hash is persisted.
pub(crate) async fn issue_account_link_code(
    State(state): State<AppState>,
    Extension(account): Extension<Account>,
    Extension(session): Extension<AuthenticatedSession>,
) -> Result<Json<AccountLinkCodeResponse>, ApiError> {
    let now = state.now_epoch();
    if session.created_at_epoch <= now - RECENT_AUTH_WINDOW_SECS {
        return Err(ApiError::unauthorized(
            "recent_auth_required",
            "sign in again before linking a new device",
        ));
    }
    let conn = state.db.lock().map_err(|_| ApiError::internal("db lock"))?;
    let link_code = generate_link_code();
    let expires_at = now + ACCOUNT_LINK_TTL_SECS;
    conn.execute(
        "DELETE FROM account_link_code WHERE account_id = ?1 OR expires_at_epoch <= ?2",
        params![account.id, now],
    )
    .map_err(ApiError::internal)?;
    conn.execute(
        "INSERT INTO account_link_code (code_hash, account_id, expires_at_epoch, created_at_epoch)
         VALUES (?1, ?2, ?3, ?4)",
        params![hash_token(&link_code), account.id, expires_at, now],
    )
    .map_err(ApiError::internal)?;
    Ok(Json(AccountLinkCodeResponse {
        link_code,
        expires_at_epoch: expires_at,
    }))
}

/// Attach a freshly OTP-proven email identity to the account named by the
/// short-lived link code. This path never creates a provisional account.
pub async fn attach_account_link(
    State(state): State<AppState>,
    Json(req): Json<AccountLinkRequest>,
) -> Result<Json<AuthResponse>, ApiError> {
    let email = normalize_email(&req.email)
        .ok_or_else(|| ApiError::bad_request("enter a valid email address"))?;
    let code = req.code.trim();
    let link_code = req.link_code.trim().to_uppercase();
    if code.is_empty() || link_code.is_empty() {
        return Err(ApiError::bad_request(
            "link code and email code are required",
        ));
    }
    let now = state.now_epoch();
    let mut conn = state.db.lock().map_err(|_| ApiError::internal("db lock"))?;
    let tx = conn.transaction().map_err(ApiError::internal)?;

    let target: Option<(i64, i64)> = tx
        .query_row(
            "SELECT account_id, expires_at_epoch FROM account_link_code WHERE code_hash = ?1",
            params![hash_token(&link_code)],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(ApiError::internal)?;
    let Some((account_id, link_expires)) = target else {
        return Err(ApiError::unauthorized(
            "bad_link_code",
            "that link code isn't valid",
        ));
    };
    if now >= link_expires {
        tx.execute(
            "DELETE FROM account_link_code WHERE code_hash = ?1",
            params![hash_token(&link_code)],
        )
        .map_err(ApiError::internal)?;
        tx.commit().map_err(ApiError::internal)?;
        return Err(ApiError::unauthorized(
            "bad_link_code",
            "that link code expired",
        ));
    }

    let tx = redeem_email_code(tx, &email, code, now)?;

    link_email_identity(&tx, account_id, &email)?;
    tx.execute(
        "DELETE FROM account_link_code WHERE code_hash = ?1",
        params![hash_token(&link_code)],
    )
    .map_err(ApiError::internal)?;
    let response = issue_session(&tx, account_id, now)?;
    tx.commit().map_err(ApiError::internal)?;
    Ok(Json(response))
}

/// Points a proven email at `account_id`. 409 when it already belongs to
/// another account; the caller then drops its transaction, which also puts the
/// redeemed code back.
fn link_email_identity(conn: &Connection, account_id: i64, email: &str) -> Result<(), ApiError> {
    let identity = format!("email:{email}");
    let owner = identity_owner(conn, &identity)?;
    if owner.is_some_and(|owner| owner != account_id) {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "identity_already_linked",
            "this email is its own account; use export and restore to move data",
        ));
    }
    conn.execute(
        "INSERT OR IGNORE INTO account_identity (identity, account_id) VALUES (?1, ?2)",
        params![identity, account_id],
    )
    .map_err(ApiError::internal)?;
    conn.execute(
        "UPDATE account SET email = ?1 WHERE id = ?2",
        params![email, account_id],
    )
    .map_err(ApiError::internal)?;
    Ok(())
}

fn identity_owner(conn: &Connection, identity: &str) -> Result<Option<i64>, ApiError> {
    conn.query_row(
        "SELECT account_id FROM account_identity WHERE identity = ?1",
        params![identity],
        |row| row.get(0),
    )
    .optional()
    .map_err(ApiError::internal)
}

/// `POST /v1/account/email` — attach a proven email to the signed-in account,
/// so a guest can reach the same days from any device (docs/WEB.md).
///
/// A 409 leaves the code unspent: the client can offer to sign in to the
/// account that owns the address with the same code.
///
/// An account that already has a real identity needs a recent sign-in, like
/// `issue_account_link_code`: otherwise a stolen bearer token could add an
/// address of its own and keep the account. A guest has nothing to sign in
/// with, so any live guest session will do.
pub(crate) async fn attach_email(
    State(state): State<AppState>,
    Extension(account): Extension<Account>,
    Extension(session): Extension<AuthenticatedSession>,
    Json(req): Json<EmailVerifyBody>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let email = normalize_email(&req.email)
        .ok_or_else(|| ApiError::bad_request("enter a valid email address"))?;
    let code = req.code.trim();
    if code.is_empty() {
        return Err(ApiError::bad_request("enter the code from your email"));
    }
    let now = state.now_epoch();

    let was_guest = {
        let mut conn = state.db.lock().map_err(|_| ApiError::internal("db lock"))?;
        let tx = conn.transaction().map_err(ApiError::internal)?;
        // The account may have been deleted since the middleware ran.
        load_account(&tx, account.id)?;
        let already_mine = identity_owner(&tx, &format!("email:{email}"))? == Some(account.id);
        let was_guest = is_guest_only(&tx, account.id)?;
        if !was_guest && !already_mine && session.created_at_epoch <= now - RECENT_AUTH_WINDOW_SECS
        {
            return Err(ApiError::unauthorized(
                "recent_auth_required",
                "sign in again before adding another email",
            ));
        }
        let tx = redeem_email_code(tx, &email, code, now)?;
        link_email_identity(&tx, account.id, &email)?;
        tx.commit().map_err(ApiError::internal)?;
        was_guest
    };
    // A guest was never announced. The first email makes it an account the
    // operator hears about, once: from here on it is no longer guest-only.
    if was_guest {
        state.notify_signup(Some(&email));
    }
    Ok(Json(serde_json::json!({
        "account_id": account.id,
        "email": email,
    })))
}

/// True when nothing but guest keys leads to this account.
pub(crate) fn is_guest_only(conn: &Connection, account_id: i64) -> Result<bool, ApiError> {
    conn.query_row(
        "SELECT NOT EXISTS (SELECT 1 FROM account_identity
         WHERE account_id = ?1 AND identity NOT LIKE 'guest:%')",
        params![account_id],
        |r| r.get(0),
    )
    .map_err(ApiError::internal)
}

// --- guests (docs/WEB.md "Server additions") --------------------------------

const GUEST_COOKIE: &str = "drome_guest";
/// 32 random bytes in unpadded base64url.
const GUEST_KEY_LEN: usize = 43;
/// 400 days, the longest a browser will keep a cookie.
const GUEST_COOKIE_MAX_AGE_SECS: i64 = 34_560_000;

#[derive(Deserialize)]
pub struct GuestAuthRequest {
    pub guest_key: String,
}

#[derive(Serialize)]
struct GuestRecoverResponse {
    #[serde(flatten)]
    session: AuthResponse,
    guest_key: String,
    /// The address this person added, so the app can show how they sign in.
    email: Option<String>,
}

fn valid_guest_key(key: &str) -> bool {
    key.len() == GUEST_KEY_LEN
        && key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn guest_identity(key: &str) -> String {
    format!("guest:{}", hash_token(key))
}

/// `POST /v1/auth/guest` — get or create the account behind a random key the
/// browser made. No email, no name, no signup notification.
pub(crate) async fn guest_auth(
    State(state): State<AppState>,
    Extension(ClientIp(ip)): Extension<ClientIp>,
    Json(req): Json<GuestAuthRequest>,
) -> Result<Response, ApiError> {
    if !valid_guest_key(&req.guest_key) {
        return Err(ApiError::bad_request(
            "guest_key must be 32 random bytes in base64url",
        ));
    }
    let identity = guest_identity(&req.guest_key);
    let now = state.now_epoch();
    let session = {
        let mut conn = state.db.lock().map_err(|_| ApiError::internal("db lock"))?;
        let tx = conn.transaction().map_err(ApiError::internal)?;
        let account_id = match identity_owner(&tx, &identity)? {
            Some(account_id) => account_id,
            None => {
                // Only a NEW account costs anything here, so a classroom that
                // reloads the page doesn't use up its own allowance.
                state.check_guest_creation_rate_limit(ip)?;
                tx.execute(
                    "INSERT INTO account (apple_sub, email, created_at_epoch)
                     VALUES (?1, NULL, ?2)",
                    params![identity, now],
                )
                .map_err(ApiError::internal)?;
                let account_id = tx.last_insert_rowid();
                tx.execute(
                    "INSERT INTO account_identity (identity, account_id) VALUES (?1, ?2)",
                    params![identity, account_id],
                )
                .map_err(ApiError::internal)?;
                account_id
            }
        };
        let session = issue_session(&tx, account_id, now)?;
        tx.commit().map_err(ApiError::internal)?;
        session
    };
    guest_response(
        guest_cookie(&state, Some(&req.guest_key)),
        Json(session).into_response(),
    )
}

/// Refuses anything but a JSON request. These two routes act on the cookie
/// alone, and JSON is what a form on another site can't send.
fn require_json(headers: &HeaderMap) -> Result<(), ApiError> {
    let is_json = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(';').next())
        .is_some_and(|v| v.trim().eq_ignore_ascii_case("application/json"));
    if is_json {
        return Ok(());
    }
    Err(ApiError::new(
        StatusCode::UNSUPPORTED_MEDIA_TYPE,
        "json_required",
        "send this as application/json",
    ))
}

/// `POST /v1/auth/guest/recover` — the browser lost its storage but kept the
/// cookie: hand back a session and the key. 204 when there is nothing to
/// recover. Never creates an account.
pub async fn guest_recover(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    require_json(&headers)?;
    let nothing = || StatusCode::NO_CONTENT.into_response();
    let Some(cookie) = guest_cookie_value(&headers) else {
        return Ok(nothing());
    };
    let now = state.now_epoch();
    let session = if valid_guest_key(&cookie) {
        let conn = state.db.lock().map_err(|_| ApiError::internal("db lock"))?;
        match identity_owner(&conn, &guest_identity(&cookie))? {
            Some(account_id) => {
                let email: Option<String> = conn
                    .query_row(
                        "SELECT email FROM account WHERE id = ?1",
                        params![account_id],
                        |row| row.get(0),
                    )
                    .map_err(ApiError::internal)?;
                Some((issue_session(&conn, account_id, now)?, email))
            }
            None => None,
        }
    } else {
        None
    };
    match session {
        Some((session, email)) => guest_response(
            // Starts the cookie's 400 days again.
            guest_cookie(&state, Some(&cookie)),
            Json(GuestRecoverResponse {
                session,
                guest_key: cookie,
                email,
            })
            .into_response(),
        ),
        // The account is gone, so the cookie leads nowhere: drop it.
        None => guest_response(guest_cookie(&state, None), nothing()),
    }
}

/// `POST /v1/auth/guest/forget` — clear the cookie. The account stays.
pub async fn guest_forget(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    require_json(&headers)?;
    guest_response(
        guest_cookie(&state, None),
        StatusCode::NO_CONTENT.into_response(),
    )
}

/// The `Set-Cookie` value holding `key`, or clearing the cookie.
fn guest_cookie(state: &AppState, key: Option<&str>) -> String {
    let secure = if state.insecure_cookies {
        ""
    } else {
        " Secure;"
    };
    let max_age = key.map_or(0, |_| GUEST_COOKIE_MAX_AGE_SECS);
    format!(
        "{GUEST_COOKIE}={}; HttpOnly;{secure} SameSite=Strict; Path=/v1/auth/guest; Max-Age={max_age}",
        key.unwrap_or("")
    )
}

fn guest_response(cookie: String, mut response: Response) -> Result<Response, ApiError> {
    let headers = response.headers_mut();
    headers.insert(
        header::SET_COOKIE,
        HeaderValue::from_str(&cookie).map_err(ApiError::internal)?,
    );
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    Ok(response)
}

fn guest_cookie_value(headers: &HeaderMap) -> Option<String> {
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(';'))
        .filter_map(|pair| pair.trim().split_once('='))
        .find(|(name, value)| *name == GUEST_COOKIE && !value.is_empty())
        .map(|(_, value)| value.to_owned())
}

/// Inserts a fresh session for `account_id` and returns its tokens. Clears out
/// expired sessions, and the account's oldest past `MAX_SESSIONS`.
fn issue_session(
    conn: &rusqlite::Connection,
    account_id: i64,
    now: i64,
) -> Result<AuthResponse, ApiError> {
    let access_token = new_token();
    let refresh_token = new_token();
    let expires_at = now + SESSION_TTL_SECS;
    conn.execute(
        "INSERT INTO session (account_id, access_hash, refresh_hash, created_at_epoch,
                              expires_at_epoch)
         VALUES (?1, ?2, ?3, ?4, ?5)",
        params![
            account_id,
            hash_token(&access_token),
            hash_token(&refresh_token),
            now,
            expires_at
        ],
    )
    .map_err(ApiError::internal)?;
    conn.execute(
        "DELETE FROM session WHERE expires_at_epoch <= ?1",
        params![now],
    )
    .map_err(ApiError::internal)?;
    // By expiry, so a device that keeps refreshing an old session keeps it.
    conn.execute(
        "DELETE FROM session WHERE account_id = ?1 AND id NOT IN (
             SELECT id FROM session WHERE account_id = ?1
             ORDER BY expires_at_epoch DESC, id DESC LIMIT ?2)",
        params![account_id, MAX_SESSIONS],
    )
    .map_err(ApiError::internal)?;
    Ok(AuthResponse {
        account_id,
        access_token,
        refresh_token,
        expires_at_epoch: expires_at,
    })
}

// --- middleware ------------------------------------------------------------

/// Extracts + validates the `Authorization: Bearer` session token, loads the
/// account and the session that presented the token, and stashes both in the
/// request extensions for downstream handlers.
pub async fn require_auth(
    State(state): State<AppState>,
    mut req: Request,
    next: Next,
) -> Result<Response, ApiError> {
    let token = bearer_token(&req)?;
    let now = state.now_epoch();
    let (account, session) = {
        let conn = state.db.lock().map_err(|_| ApiError::internal("db lock"))?;
        let access_hash = hash_token(&token);
        let authenticated: Option<(i64, i64)> = conn
            .query_row(
                "SELECT account_id, created_at_epoch FROM session
                 WHERE access_hash = ?1 AND expires_at_epoch > ?2",
                params![access_hash, now],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(ApiError::internal)?;
        let Some((account_id, created_at_epoch)) = authenticated else {
            return Err(ApiError::unauthorized(
                "bad_session",
                "invalid or expired session",
            ));
        };
        (
            load_account(&conn, account_id)?,
            AuthenticatedSession { created_at_epoch },
        )
    };

    // Per-token rate limit (simple in-memory token bucket).
    state.check_rate_limit(&token)?;

    req.extensions_mut().insert(account);
    req.extensions_mut().insert(session);
    Ok(next.run(req).await)
}

/// Per-IP rate limit for the anonymous `/v1/auth/*` routes (docs/PHASE2.md:
/// server-side rate limiting). These have no bearer token to key the per-token
/// limiter on, yet each does real work (RSA verify / indexed DB lookup), so an
/// unthrottled anonymous caller is a cheap DoS. Runs before the handler.
pub async fn public_auth_rate_limit(
    State(state): State<AppState>,
    mut req: Request,
    next: Next,
) -> Result<Response, ApiError> {
    let ip = client_ip(&req, state.trusted_proxy_ip);
    state.check_auth_ip_rate_limit(ip)?;
    req.extensions_mut().insert(ClientIp(ip));
    Ok(next.run(req).await)
}

/// The caller's address as `client_ip` resolved it, for handlers with a limit
/// of their own. Used for rate limiting only; never stored or logged.
#[derive(Debug, Clone, Copy)]
pub(crate) struct ClientIp(pub Option<IpAddr>);

/// Per-IP rate limit for the public read routes (invites, web config).
pub async fn public_read_rate_limit(
    State(state): State<AppState>,
    req: Request,
    next: Next,
) -> Result<Response, ApiError> {
    state.check_public_ip_rate_limit(client_ip(&req, state.trusted_proxy_ip))?;
    Ok(next.run(req).await)
}

/// Per-IP rate limit for `POST /v1/count`.
pub async fn count_rate_limit(
    State(state): State<AppState>,
    req: Request,
    next: Next,
) -> Result<Response, ApiError> {
    state.check_count_ip_rate_limit(client_ip(&req, state.trusted_proxy_ip))?;
    Ok(next.run(req).await)
}

/// Apache appends the client address to X-Forwarded-For (docs/PHASE2.md).
/// Only the last entry from the configured socket peer is authoritative.
fn client_ip(req: &Request, trusted_proxy: Option<IpAddr>) -> Option<IpAddr> {
    let peer = req.extensions().get::<ConnectInfo<SocketAddr>>()?;
    let peer = peer.0.ip().to_canonical();
    if Some(peer) == trusted_proxy {
        let forwarded = req.headers().get_all("x-forwarded-for");
        let client = forwarded
            .iter()
            .next_back()
            .and_then(|field| field.as_bytes().rsplit(|byte| *byte == b',').next())
            .and_then(|entry| std::str::from_utf8(entry).ok())
            .and_then(|entry| entry.trim().parse::<IpAddr>().ok());
        if let Some(client) = client {
            return Some(client.to_canonical());
        }
    }
    Some(peer)
}

fn bearer_token(req: &Request) -> Result<String, ApiError> {
    let value = req
        .headers()
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| ApiError::unauthorized("no_auth", "missing Authorization header"))?;
    let token = value
        .strip_prefix("Bearer ")
        .or_else(|| value.strip_prefix("bearer "))
        .ok_or_else(|| ApiError::unauthorized("no_auth", "expected Bearer token"))?;
    if token.trim().is_empty() {
        return Err(ApiError::unauthorized("no_auth", "empty bearer token"));
    }
    Ok(token.to_owned())
}

pub fn load_account(conn: &rusqlite::Connection, account_id: i64) -> Result<Account, ApiError> {
    conn.query_row(
        "SELECT id, apple_sub, email FROM account WHERE id = ?1",
        params![account_id],
        |r| {
            Ok(Account {
                id: r.get(0)?,
                apple_sub: r.get(1)?,
                email: r.get(2)?,
            })
        },
    )
    .optional()
    .map_err(ApiError::internal)?
    .ok_or_else(|| ApiError::unauthorized("bad_session", "account not found"))
}

/// `DELETE /v1/account` — wipes the account and everything owned by it
/// (events, config, sessions, memberships, entitlement). Local data is
/// untouched; this is the App Store account-deletion requirement. Guest keys
/// are identities like any other, and the response clears the guest cookie.
pub async fn delete_account(
    State(state): State<AppState>,
    Extension(account): Extension<Account>,
) -> Result<Response, ApiError> {
    let mut conn = state.db.lock().map_err(|_| ApiError::internal("db lock"))?;
    // ALL of it in ONE transaction: a mid-way failure must leave the account
    // fully intact, never half-deleted-but-still-present (the user asked to be
    // erased; a stripped-yet-surviving account row is both a broken deletion
    // and a privacy failure). Without the tx, each autocommitted delete lands
    // before a later FK failure, stranding exactly that state.
    let tx = conn.transaction().map_err(ApiError::internal)?;
    remove_account(&tx, account.id, &state.group_pass)?;
    tx.commit().map_err(ApiError::internal)?;
    state.presence.forget(account.id);
    guest_response(
        guest_cookie(&state, None),
        StatusCode::NO_CONTENT.into_response(),
    )
}

/// Deletes the account and everything that belongs to it. Call it inside a
/// transaction.
fn remove_account(conn: &Connection, account_id: i64, pass: &GroupPass) -> Result<(), ApiError> {
    // Groups that are about to have a free seat.
    let left_groups: Vec<String> = {
        let mut stmt = conn
            .prepare("SELECT group_id FROM membership WHERE account_id = ?1")
            .map_err(ApiError::internal)?;
        let rows = stmt
            .query_map(params![account_id], |r| r.get(0))
            .map_err(ApiError::internal)?;
        rows.collect::<rusqlite::Result<_>>()
            .map_err(ApiError::internal)?
    };
    // Child rows first (all reference account(id)). Memberships go BEFORE the
    // group cleanup below so group emptiness reflects this account's departure.
    for sql in [
        "DELETE FROM event WHERE account_id = ?1",
        "DELETE FROM config_slot WHERE account_id = ?1",
        "DELETE FROM session WHERE account_id = ?1",
        "DELETE FROM nudge WHERE from_account = ?1 OR to_account = ?1",
        "DELETE FROM membership WHERE account_id = ?1",
        "DELETE FROM group_waiting WHERE account_id = ?1",
        "DELETE FROM entitlement WHERE account_id = ?1",
        "DELETE FROM account_link_code WHERE account_id = ?1",
        "DELETE FROM account_identity WHERE account_id = ?1",
    ] {
        conn.execute(sql, params![account_id])
            .map_err(ApiError::internal)?;
    }
    // Each seat given up goes to whoever has waited longest.
    for group_id in &left_groups {
        crate::groups::admit_waiting(conn, group_id, pass)?;
    }
    // Groups the account was the LAST member of are now empty: delete them (and
    // any nudges that referenced them) so no orphan rows survive.
    conn.execute(
        "DELETE FROM nudge WHERE group_id NOT IN (SELECT DISTINCT group_id FROM membership)",
        [],
    )
    .map_err(ApiError::internal)?;
    conn.execute(
        "DELETE FROM groups WHERE id NOT IN (SELECT DISTINCT group_id FROM membership)",
        [],
    )
    .map_err(ApiError::internal)?;
    conn.execute(
        "DELETE FROM group_waiting WHERE group_id NOT IN (SELECT id FROM groups)",
        [],
    )
    .map_err(ApiError::internal)?;
    // A group the account CREATED but that still has other members MUST survive
    // — yet groups.created_by_account is `NOT NULL REFERENCES account(id)`, so
    // that dangling creator reference would make `DELETE FROM account` fail the
    // foreign-key check. Hand it to the longest-standing member (every
    // surviving group has one, since empty groups were just deleted) so no
    // reference to the departing account is left before we delete it.
    conn.execute(crate::db::REASSIGN_ABSENT_ORGANIZERS_SQL, [])
        .map_err(ApiError::internal)?;
    // Now nothing references the account: delete it.
    conn.execute("DELETE FROM account WHERE id = ?1", params![account_id])
        .map_err(ApiError::internal)?;
    Ok(())
}

// ---------------------------------------------------------------------------
// POST /v1/account/absorb-guest  { guest_key }
// ---------------------------------------------------------------------------

/// Someone used Drome as a guest and then signed in to an account they already
/// had. Moves the guest's places in groups here and ends the guest account, so
/// they are not in their groups twice. Both credentials are needed: the bearer
/// token of the account that stays and the key of the one that goes. The days
/// are the client's to move.
pub(crate) async fn absorb_guest(
    State(state): State<AppState>,
    Extension(account): Extension<Account>,
    Json(req): Json<GuestAuthRequest>,
) -> Result<StatusCode, ApiError> {
    let mut conn = state.db.lock().map_err(|_| ApiError::internal("db lock"))?;
    let tx = conn.transaction().map_err(ApiError::internal)?;
    // The account may have been deleted since the middleware ran.
    load_account(&tx, account.id)?;
    let Some(guest) = identity_owner(&tx, &guest_identity(&req.guest_key))? else {
        return Err(ApiError::not_found("no account opens with that key"));
    };
    if guest == account.id {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "same_account",
            "that key already opens this account",
        ));
    }
    if !is_guest_only(&tx, guest)? {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "not_a_guest",
            "that account has its own sign-in, so it stays",
        ));
    }
    crate::groups::move_places(&tx, guest, account.id)?;
    remove_account(&tx, guest, &state.group_pass)?;
    tx.commit().map_err(ApiError::internal)?;
    state.presence.forget(guest);
    Ok(StatusCode::NO_CONTENT)
}
