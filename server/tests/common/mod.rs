//! Shared test scaffolding: an in-process server (mock JWKS), signed Apple
//! identity tokens, a JSON request helper over `tower::ServiceExt`, and real
//! client stores to sync against it.

// Each test binary uses its own part of this module.
#![allow(dead_code)]

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};

use axum::body::Body;
use axum::extract::ConnectInfo;
use axum::http::{HeaderMap, Request, StatusCode};
use axum::Router;
use drome_core::{
    DromeStore, LocalInstant, NewChallenge, PreparedSync, RulesetKind, SyncOutcome,
    SyncResponseChanges,
};
use drome_server::email::EmailSender;
use drome_server::error::ApiError;
use drome_server::jwks::{Jwk, JwtAppleVerifier, StaticJwksProvider};
use drome_server::{build_router, db, AppState, Clock};
use jsonwebtoken::{encode, Algorithm, EncodingKey, Header};
use serde::Serialize;
use serde_json::{json, Value};
use tempfile::TempDir;
use tower::ServiceExt;

pub const TEST_KID: &str = "drome-test-key-1";
pub const AUDIENCE: &str = "day.drome.app";
pub const ISSUER: &str = "https://appleid.apple.com";

/// A throwaway RSA-2048 key (PKCS#1 PEM). Test-only; never used anywhere real.
pub const TEST_RSA_PEM: &str = "-----BEGIN RSA PRIVATE KEY-----
MIIEowIBAAKCAQEA3RilSeXB3/lUyB/5WBKsm789noDaDVw6ejgMWfFCGSdgQr00
BUbvOcZiBXyHkDCCgTM4fyTntQHOeW/e4HoTAJfpXCI7xiKyK5uUZ57EgJXbdX/p
31E7g8CadW3/skPrSZ8gLjAHSvpaEMFMGzbEgTSEZEat/fLgh9clIzXY5+ZVgKPh
I/VnkODA3xe1hFs+p1wo/qeAIKYrRzMsS2ea1ZRTz0GVqYTMzxwpVepijVtlHGhL
TEUSuYKtCigJz336zJJg82Ty3qDrGxWPc18ej6687GV72rFLTHqFvPioE6AlQp9N
HMNBvnDXfTpy99fF3UoVGMcuvs+3JnM0AGw9OwIDAQABAoIBAQCAwPp4l1EY8mTa
Ciy1imJ0bKEgrd7NyvjO9dbThfi9Fz4qf25M6Gsl1Q5+LW/wmx9UyBRNjptUwJGS
DIDZbp2kSdL+8XynvMrPNFHvKfk6/IoJ2gzDHNYwurf4TK+MC5t4iy89VoDYvAQ5
H6gHbRRwPboffz2R1p/E25hn8dK38EiUxz+c/FqMJBnfkOY7yh4Jl0/Ko6Recktp
c0fzfMGHIIw2/1sXjh8mkxPoqhT0flBJdzDGVIDoqMHW7GXLNP1uswBdLosus82k
OiliP3ruWzsO1SinVVGlOE0ZXenWBrmbaz6FYZjZiJopBu9q3/i0++Jem91w9Y2W
P9ZpReSJAoGBAPJQcKqCJq891yZSr03YjkqQJ6kgKDOg9LrsaxwUCDBi4K3Xmg/8
KooHopJ1pCRH9RwkdjSVHYA2cPIbGmLad7wX7giql010//mnFga+05FegkQsxZbC
ihJdLrteILvVuOGkaqIbCljCsHPTeN21Rx1SZRUrLurpZ2KFjbg9K6d3AoGBAOmV
a67cDrpp8lyC0vOhMza6IF+vkumBd1nb0C1PKQXYtJrvromwYFcLlWV0kZLN+TuB
9CcxXFBAh+xs7AqtO7APuR/8PD9K7XSuxAu+lK312zYsjLwBm9fIhOQjFZXjFy4I
FomOz8ZwEt6T6kvAXZ2OPNrigV8HI3qaKm15epFdAoGAOAmKRKRcteIjQ2WTzPjr
zyqPQXmCUo5CiofqLVAkpKv5MbrOkivK2qjxW9WA5DMP6DY2b+qcK+5rKFJEQ+Aq
GIGgNrjczLjmCaIuYdj3rIKitYl1GGxc6epKyGH4R/ghDW2si1idh/FeRSr+pKcr
jwhjAAZAj2ry0cH5CEZ9NfkCgYA1dIJ+M9ITCyfxz+ai5qMnxRSfkTiXw48iu1E6
7UDAG8XJJ0zUKc8CXJ5F55Vg+U4uNiE/zuYHX507l/m0v8xHEHIXRcwr1+Pbrhsj
bOvtm7QdA7j5VYzqpvLymqzX7m5hlGxD8rDOAtvun/8gctd5tRFsLiXZL3MJHbrT
7tcD6QKBgH5LEMKE1zOKHv4SItVdEyywtWF5tLJE1gL9OxVodAbaQdO4hIIpBi28
7h8VqJbG3tWgx5wnf1/Tl/GH6qJU2C9l4EaOUlz+OGO4YL8/SniwaAS9GiIIDktz
zYwwn4ilGEC1BScHwA1oB8fpD1ZFAEWgiKSXpFjgp8J+1gD/Gi6J
-----END RSA PRIVATE KEY-----";

/// The matching public key, in JWKS `n`/`e` (base64url) form.
pub fn test_jwk() -> Jwk {
    Jwk {
        kid: TEST_KID.to_owned(),
        n: "3RilSeXB3_lUyB_5WBKsm789noDaDVw6ejgMWfFCGSdgQr00BUbvOcZiBXyHkDCCgTM4fyTntQHOeW_e4HoTAJfpXCI7xiKyK5uUZ57EgJXbdX_p31E7g8CadW3_skPrSZ8gLjAHSvpaEMFMGzbEgTSEZEat_fLgh9clIzXY5-ZVgKPhI_VnkODA3xe1hFs-p1wo_qeAIKYrRzMsS2ea1ZRTz0GVqYTMzxwpVepijVtlHGhLTEUSuYKtCigJz336zJJg82Ty3qDrGxWPc18ej6687GV72rFLTHqFvPioE6AlQp9NHMNBvnDXfTpy99fF3UoVGMcuvs-3JnM0AGw9Ow".to_owned(),
        e: "AQAB".to_owned(),
    }
}

#[derive(Serialize)]
struct AppleClaims {
    sub: String,
    aud: String,
    iss: String,
    exp: i64,
    iat: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    email: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    nonce: Option<String>,
}

/// Signs an Apple-style identity token with the test key.
pub fn sign_token(sub: &str, aud: &str, iss: &str, exp_offset_secs: i64) -> String {
    sign_token_with_nonce(sub, aud, iss, exp_offset_secs, None)
}

/// Signs an Apple-style identity token that carries a `nonce` claim (the
/// `sha256(raw_nonce)` hex a real SIWA flow would embed). `nonce = None` omits
/// the claim entirely (legacy tokens).
pub fn sign_token_with_nonce(
    sub: &str,
    aud: &str,
    iss: &str,
    exp_offset_secs: i64,
    nonce: Option<&str>,
) -> String {
    let now = now_epoch();
    let claims = AppleClaims {
        sub: sub.to_owned(),
        aud: aud.to_owned(),
        iss: iss.to_owned(),
        exp: now + exp_offset_secs,
        iat: now,
        email: Some(format!("{sub}@privaterelay.appleid.com")),
        nonce: nonce.map(str::to_owned),
    };
    let mut header = Header::new(Algorithm::RS256);
    header.kid = Some(TEST_KID.to_owned());
    let key = EncodingKey::from_rsa_pem(TEST_RSA_PEM.as_bytes()).expect("encoding key");
    encode(&header, &claims, &key).expect("sign token")
}

/// A valid, non-expired identity token for `sub`.
pub fn valid_token(sub: &str) -> String {
    sign_token(sub, AUDIENCE, ISSUER, 3_600)
}

pub fn now_epoch() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// A server with a mock-JWKS verifier and its own temp DB.
pub struct TestServer {
    pub app: Router,
    pub state: AppState,
    _dir: TempDir,
}

pub fn test_server(beta_all_entitled: bool) -> TestServer {
    test_server_opts(beta_all_entitled, false)
}

/// Like `test_server` but with the local-dev auth affordance
/// (`POST /v1/auth/dev`) toggleable, mirroring `DROME_DEV_AUTH=1` in `main`.
pub fn test_server_opts(beta_all_entitled: bool, dev_auth: bool) -> TestServer {
    let dir = tempfile::tempdir().expect("tempdir");
    let path = dir
        .path()
        .join("server.sqlite")
        .to_string_lossy()
        .into_owned();
    let conn = db::open(&path).expect("open server db");
    let provider = StaticJwksProvider {
        keys: vec![test_jwk()],
    };
    let verifier = JwtAppleVerifier::new(Box::new(provider), AUDIENCE);
    let state = AppState::new(conn, Arc::new(verifier), beta_all_entitled).with_dev_auth(dev_auth);
    let app = build_router(state.clone());
    TestServer {
        app,
        state,
        _dir: dir,
    }
}

/// Like `test_server` but with the server clock pinned to `now_epoch`, so
/// group day-state projection ("their today") is deterministic regardless of
/// the wall clock. Session/auth math all read this same clock, so it stays
/// internally consistent.
pub fn test_server_with_clock(beta_all_entitled: bool, now_epoch: i64) -> TestServer {
    let dir = tempfile::tempdir().expect("tempdir");
    let path = dir
        .path()
        .join("server.sqlite")
        .to_string_lossy()
        .into_owned();
    let conn = db::open(&path).expect("open server db");
    let provider = StaticJwksProvider {
        keys: vec![test_jwk()],
    };
    let verifier = JwtAppleVerifier::new(Box::new(provider), AUDIENCE);
    let clock: Clock = Arc::new(move || now_epoch);
    let state = AppState::new(conn, Arc::new(verifier), beta_all_entitled).with_clock(clock);
    let app = build_router(state.clone());
    TestServer {
        app,
        state,
        _dir: dir,
    }
}

/// Captures the email OTP codes the server would have sent, keyed by the
/// (normalized) recipient — so a test can read the code and redeem it.
#[derive(Default)]
pub struct RecordingSender {
    codes: Mutex<HashMap<String, Vec<String>>>,
    /// Signup notifications: (operator recipient, new account's email or None).
    signups: Mutex<Vec<(String, Option<String>)>>,
}

impl RecordingSender {
    /// The last code recorded for `email`, if any.
    pub fn code_for(&self, email: &str) -> Option<String> {
        self.codes.lock().unwrap().get(email)?.last().cloned()
    }

    pub fn delivery_count(&self, email: &str) -> usize {
        self.codes.lock().unwrap().get(email).map_or(0, Vec::len)
    }

    /// Every signup notification recorded so far, in order.
    pub fn signups(&self) -> Vec<(String, Option<String>)> {
        self.signups.lock().unwrap().clone()
    }
}

impl EmailSender for RecordingSender {
    fn send_login_code(&self, to: &str, code: &str) -> Result<(), ApiError> {
        self.codes
            .lock()
            .unwrap()
            .entry(to.to_owned())
            .or_default()
            .push(code.to_owned());
        Ok(())
    }

    fn send_signup_notification(
        &self,
        to: &str,
        new_account_email: Option<&str>,
    ) -> Result<(), ApiError> {
        self.signups
            .lock()
            .unwrap()
            .push((to.to_owned(), new_account_email.map(str::to_owned)));
        Ok(())
    }
}

/// A server with a mock JWKS, an injected `clock`, and an injected email
/// `sender` — for the email OTP tests, which need both deterministic time
/// (expiry) and access to the code that "was sent".
pub fn test_server_email(
    beta_all_entitled: bool,
    clock: Clock,
    sender: Arc<dyn EmailSender>,
) -> TestServer {
    test_server_email_in_dir(
        beta_all_entitled,
        clock,
        sender,
        tempfile::tempdir().expect("tempdir"),
    )
}

/// Allows migration tests to provide a database before opening the router.
pub fn test_server_email_in_dir(
    beta_all_entitled: bool,
    clock: Clock,
    sender: Arc<dyn EmailSender>,
    dir: TempDir,
) -> TestServer {
    let path = dir
        .path()
        .join("server.sqlite")
        .to_string_lossy()
        .into_owned();
    let conn = db::open(&path).expect("open server db");
    let provider = StaticJwksProvider {
        keys: vec![test_jwk()],
    };
    let verifier = JwtAppleVerifier::new(Box::new(provider), AUDIENCE);
    let state = AppState::new(conn, Arc::new(verifier), beta_all_entitled)
        .with_clock(clock)
        .with_email_sender(sender)
        .with_signup_notify_to(Some("ops@drome.test".to_owned()));
    let app = build_router(state.clone());
    TestServer {
        app,
        state,
        _dir: dir,
    }
}

/// Fires one anonymous JSON POST with transport-supplied socket metadata.
pub async fn json_request_from_peer(
    app: &Router,
    uri: &str,
    peer: SocketAddr,
    forwarded_for: &[&str],
    body: Value,
) -> (StatusCode, Value) {
    let mut request = Request::builder()
        .method("POST")
        .uri(uri)
        .header("content-type", "application/json")
        .extension(ConnectInfo(peer));
    for value in forwarded_for {
        request = request.header("x-forwarded-for", *value);
    }
    let request = request
        .body(Body::from(serde_json::to_vec(&body).expect("body json")))
        .expect("build request");
    json_response(app, request).await
}

/// Fires one JSON request at the app and returns (status, parsed JSON body).
pub async fn json_request(
    app: &Router,
    method: &str,
    uri: &str,
    token: Option<&str>,
    body: Value,
) -> (StatusCode, Value) {
    let body = Body::from(serde_json::to_vec(&body).expect("body json"));
    json_request_with_body(app, method, uri, token, body).await
}

/// Sends a JSON body whose bytes can be supplied asynchronously by the test.
pub async fn json_request_with_body(
    app: &Router,
    method: &str,
    uri: &str,
    token: Option<&str>,
    body: Body,
) -> (StatusCode, Value) {
    let mut builder = Request::builder()
        .method(method)
        .uri(uri)
        .header("content-type", "application/json");
    if let Some(t) = token {
        builder = builder.header("authorization", format!("Bearer {t}"));
    }
    json_response(app, builder.body(body).expect("build request")).await
}

async fn json_response(app: &Router, request: Request<Body>) -> (StatusCode, Value) {
    let (status, _, value) = full_response(app, request).await;
    (status, value)
}

/// Sends any request and also returns the response headers.
pub async fn full_response(app: &Router, request: Request<Body>) -> (StatusCode, HeaderMap, Value) {
    let response = app
        .clone()
        .oneshot(request)
        .await
        .expect("oneshot response");
    let status = response.status();
    let headers = response.headers().clone();
    let bytes = axum::body::to_bytes(response.into_body(), 4 * 1024 * 1024)
        .await
        .expect("read body");
    let value = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes).unwrap_or(Value::Null)
    };
    (status, headers, value)
}

pub const TZ: i32 = -18_000;
pub const GALLON_ML: i64 = 3_785;
pub const CTX: &str = "acct";

// --- client-store helpers --------------------------------------------------

pub struct Client {
    _dir: TempDir,
    pub store: Arc<DromeStore>,
}

pub fn new_client() -> Client {
    let dir = tempfile::tempdir().expect("tempdir");
    let path = dir
        .path()
        .join("client.sqlite")
        .to_string_lossy()
        .into_owned();
    let store = DromeStore::open(path).expect("open client store");
    Client { _dir: dir, store }
}

pub fn at(date: &str, hour: i64, minute: i64) -> LocalInstant {
    let d = drome_core::time::parse_date(date).expect("test date");
    let wall =
        drome_core::time::wall_secs_at_midnight(d).expect("in range") + hour * 3_600 + minute * 60;
    LocalInstant {
        epoch_secs: wall - i64::from(TZ),
        tz_offset_secs: TZ,
    }
}

pub fn challenge_cfg(start_date: &str, created_at: LocalInstant) -> NewChallenge {
    NewChallenge {
        ruleset: RulesetKind::Flexible,
        start_date: start_date.into(),
        length_days: 75,
        day_cutoff_minutes: 240,
        waking_start_minutes: 420,
        waking_end_minutes: 1320,
        initial_water_goal_ml: GALLON_ML,
        diet_description: Some("no sweets, no alcohol".into()),
        current_book: Some("Deep Work".into()),
        created_at,
    }
}

pub fn sync_request_body(prepared: &PreparedSync) -> Value {
    let config: Value = serde_json::from_str(&prepared.config_json).expect("config json");
    json!({
        "device_id": prepared.device_id,
        "last_server_seq": prepared.last_server_seq,
        "events": prepared.events,
        "config": config,
    })
}

/// One full sync round-trip for a client store against the server, returning
/// the parsed response so tests can inspect wire fields and conflicts.
pub async fn sync(app: &Router, token: &str, store: &DromeStore) -> Value {
    sync_replacing(app, token, store, None).await
}

/// `sync`, starting the store's challenge in place of `replace` when given.
pub async fn sync_replacing(
    app: &Router,
    token: &str,
    store: &DromeStore,
    replace: Option<&str>,
) -> Value {
    let prepared = store
        .prepare_sync(CTX.into(), 10_000)
        .expect("prepare sync");
    let mut body = sync_request_body(&prepared);
    if let Some(id) = replace {
        body["replace_challenge_id"] = json!(id);
    }
    let (status, resp) = json_request(app, "POST", "/v1/sync", Some(token), body).await;
    assert_eq!(status, StatusCode::OK, "sync failed: {resp}");

    let changes = SyncResponseChanges {
        acked_uuids: serde_json::from_value(resp["acked_uuids"].clone()).expect("acked"),
        config_json: resp["config"].to_string(),
        winner_challenge_id: resp["active_challenge_conflict"]["winner_challenge_id"]
            .as_str()
            .map(str::to_owned),
        events: serde_json::from_value(resp["events"].clone()).expect("pulled events"),
        new_last_server_seq: resp["new_last_server_seq"].as_i64().expect("new seq"),
    };
    let result = store
        .apply_sync_response(prepared.local_context, changes)
        .expect("apply sync response");
    assert_eq!(result.outcome, SyncOutcome::Applied);
    resp
}
