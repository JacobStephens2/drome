//! drome-server integration tests (docs/PHASE2.md "Tests"): auth against a
//! mock JWKS, session verify/refresh/revoke, the two-device sync round-trip
//! (two real client stores + one in-process server), replay/dedup, the
//! active-challenge conflict, the entitlement gate, and account deletion.

mod common;

use std::convert::Infallible;
use std::future::Future;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use axum::body::Body;
use axum::http::StatusCode;
use common::{
    json_request, json_request_from_peer, json_request_with_body, sign_token,
    sign_token_with_nonce, test_server, test_server_email, test_server_email_in_dir,
    test_server_opts, test_server_with_clock, valid_token, RecordingSender, AUDIENCE, ISSUER,
};
use drome_core::{
    BackfilledDay, DromeStore, LocalInstant, NewChallenge, PreparedSync, RulesetKind, SyncOutcome,
    SyncResponseChanges, WireEvent, JOB_EXTRA_ID,
};
use drome_server::Clock;
use futures_util::stream;
use serde_json::{json, Value};
use tempfile::TempDir;
use tokio::{sync::oneshot, time::timeout};

const TZ: i32 = -18_000;
const GALLON_ML: i64 = 3_785;
const CTX: &str = "acct";

// --- client-store helpers --------------------------------------------------

struct Client {
    _dir: TempDir,
    store: Arc<DromeStore>,
}

fn new_client() -> Client {
    let dir = tempfile::tempdir().expect("tempdir");
    let path = dir
        .path()
        .join("client.sqlite")
        .to_string_lossy()
        .into_owned();
    let store = DromeStore::open(path).expect("open client store");
    Client { _dir: dir, store }
}

fn at(date: &str, hour: i64, minute: i64) -> LocalInstant {
    let d = drome_core::time::parse_date(date).expect("test date");
    let wall =
        drome_core::time::wall_secs_at_midnight(d).expect("in range") + hour * 3_600 + minute * 60;
    LocalInstant {
        epoch_secs: wall - i64::from(TZ),
        tz_offset_secs: TZ,
    }
}

fn challenge_cfg(start_date: &str, created_at: LocalInstant) -> NewChallenge {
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

/// Logs a mixed day-14 (water + correction, two workouts, all attestations,
/// reading, a photo with a ref, an extra, and a revoke) on `store`.
fn log_mixed_day(store: &DromeStore) {
    let d = "2026-07-04";
    store.log_water(2_000, at(d, 8, 0), None).expect("water");
    store
        .log_water_adjustment(-250, at(d, 8, 30), None)
        .expect("adjust");
    store.log_water(2_100, at(d, 9, 0), None).expect("water2");
    store
        .log_workout(45, true, Some("run".into()), None, at(d, 9, 30), None)
        .expect("outdoor");
    store
        .log_workout(30, false, None, None, at(d, 18, 0), None)
        .expect("indoor");
    store
        .log_reading("Deep Work".into(), 20, at(d, 20, 0), None)
        .expect("read");
    store.log_diet_ok(at(d, 20, 5), None).expect("diet");
    store.log_no_junk_ok(at(d, 20, 6), None).expect("no junk");
    store
        .log_photo_done(Some("/photos/day14.jpg".into()), at(d, 20, 7), None)
        .expect("photo");
    let extra = store
        .log_extra_done(JOB_EXTRA_ID.into(), at(d, 21, 0), None)
        .expect("extra");
    store
        .revoke_event(extra.event_uuid, at(d, 21, 1))
        .expect("revoke");
    store
        .log_extra_done(JOB_EXTRA_ID.into(), at(d, 21, 2), None)
        .expect("extra2");
}

fn sync_request_body(prepared: &PreparedSync) -> Value {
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
async fn sync(app: &axum::Router, token: &str, store: &DromeStore) -> Value {
    let prepared = store
        .prepare_sync(CTX.into(), 10_000)
        .expect("prepare sync");
    let (status, resp) = json_request(
        app,
        "POST",
        "/v1/sync",
        Some(token),
        sync_request_body(&prepared),
    )
    .await;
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

async fn sync_with_paused_body(
    app: &axum::Router,
    token: &str,
    body: Value,
    while_paused: impl Future<Output = ()>,
) -> (StatusCode, Value) {
    let (body_requested, wait_for_body_request) = oneshot::channel();
    let (resume_body, wait_for_resume) = oneshot::channel();
    // The real router authenticates and checks entitlement before the JSON
    // extractor polls the body. Hold that body until the other request finishes.
    let body = Body::from_stream(stream::once(async move {
        body_requested.send(()).expect("checkpoint receiver");
        wait_for_resume.await.expect("resume sync");
        Ok::<_, Infallible>(serde_json::to_vec(&body).expect("encode sync request"))
    }));
    let run_while_paused = async {
        wait_for_body_request
            .await
            .expect("sync reached JSON extraction");
        while_paused.await;
        resume_body.send(()).expect("paused sync receiver");
    };
    let (response, ()) = timeout(Duration::from_secs(5), async {
        tokio::join!(
            json_request_with_body(app, "POST", "/v1/sync", Some(token), body),
            run_while_paused
        )
    })
    .await
    .expect("sync checkpoint timed out");
    response
}

async fn authenticate(app: &axum::Router, sub: &str) -> String {
    let (status, body) = json_request(
        app,
        "POST",
        "/v1/auth/apple",
        None,
        json!({ "identity_token": valid_token(sub) }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "auth failed: {body}");
    body["access_token"]
        .as_str()
        .expect("access token")
        .to_owned()
}

// --- health + auth ---------------------------------------------------------

#[tokio::test]
async fn healthz_is_public_and_ok() {
    let srv = test_server(true);
    let (status, _b) = json_request(&srv.app, "GET", "/healthz", None, Value::Null).await;
    assert_eq!(status, StatusCode::OK);
}

#[tokio::test]
async fn healthz_reports_503_when_the_db_is_unreachable() {
    let srv = test_server(true);
    // Poison the shared DB mutex (a real outage: a handler panicked mid-write).
    // A static-200 healthz would stay green through this and greenlight a deploy
    // over a wedged DB; the query-backed one must fail closed.
    let db = srv.state.db.clone();
    let _ = std::thread::spawn(move || {
        let _guard = db.lock().expect("lock");
        panic!("poison the db mutex");
    })
    .join();

    let (status, _b) = json_request(&srv.app, "GET", "/healthz", None, Value::Null).await;
    assert_eq!(
        status,
        StatusCode::SERVICE_UNAVAILABLE,
        "healthz must fail closed when the DB is unreachable"
    );
}

#[tokio::test]
async fn apple_auth_enforces_nonce_binding() {
    use drome_server::auth::hash_token;
    let srv = test_server(true);

    // A real SIWA flow: the client picks a raw nonce and hands Apple its
    // sha256; Apple echoes that hash into the token's `nonce` claim.
    let raw = "client-raw-nonce-3f9a2c";
    let claim = hash_token(raw); // == sha256(raw) hex
    let token = sign_token_with_nonce("sub-nonce", AUDIENCE, ISSUER, 3_600, Some(&claim));

    // Matching raw nonce → a session is issued.
    let (status, body) = json_request(
        &srv.app,
        "POST",
        "/v1/auth/apple",
        None,
        json!({ "identity_token": token, "nonce": raw }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "matching nonce must authenticate");
    assert!(body["access_token"].as_str().is_some());

    // Wrong raw nonce → 401 (someone replaying a stolen token can't forge it).
    let (status, _b) = json_request(
        &srv.app,
        "POST",
        "/v1/auth/apple",
        None,
        json!({ "identity_token": token, "nonce": "attacker-guess" }),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::UNAUTHORIZED,
        "mismatched nonce rejected"
    );

    // Token carries a nonce claim but the client supplies none → 401. A token
    // minted with replay binding must not be redeemable without the raw nonce.
    let (status, _b) = json_request(
        &srv.app,
        "POST",
        "/v1/auth/apple",
        None,
        json!({ "identity_token": token }),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::UNAUTHORIZED,
        "a nonce-bound token requires the raw nonce"
    );

    // Legacy token (no nonce claim) + no supplied nonce still authenticates, so
    // the check is additive, not a hard break for pre-nonce clients.
    let legacy = valid_token("sub-legacy");
    let (status, _b) = json_request(
        &srv.app,
        "POST",
        "/v1/auth/apple",
        None,
        json!({ "identity_token": legacy }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "no-nonce token still works");
}

#[tokio::test]
async fn apple_auth_happy_expired_and_bad_audience() {
    let srv = test_server(true);

    // Happy path: a valid token mints a session.
    let (status, body) = json_request(
        &srv.app,
        "POST",
        "/v1/auth/apple",
        None,
        json!({ "identity_token": valid_token("apple-sub-1") }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(body["access_token"].as_str().is_some());
    assert!(body["refresh_token"].as_str().is_some());

    // Expired token → 401.
    let expired = sign_token("apple-sub-1", AUDIENCE, ISSUER, -3_600);
    let (status, _b) = json_request(
        &srv.app,
        "POST",
        "/v1/auth/apple",
        None,
        json!({ "identity_token": expired }),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    // Wrong audience → 401.
    let bad_aud = sign_token("apple-sub-1", "com.someone.else", ISSUER, 3_600);
    let (status, _b) = json_request(
        &srv.app,
        "POST",
        "/v1/auth/apple",
        None,
        json!({ "identity_token": bad_aud }),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn apple_auth_upserts_one_account_per_sub() {
    let srv = test_server(true);
    for _ in 0..3 {
        let (status, _b) = json_request(
            &srv.app,
            "POST",
            "/v1/auth/apple",
            None,
            json!({ "identity_token": valid_token("stable-sub") }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
    }
    let conn = srv.state.db.lock().unwrap();
    let count: i64 = conn
        .query_row("SELECT COUNT(*) FROM account", [], |r| r.get(0))
        .unwrap();
    assert_eq!(
        count, 1,
        "repeated sign-in must not create duplicate accounts"
    );
}

// --- local-dev auth (DROME_DEV_AUTH) ---------------------------------------

#[tokio::test]
async fn dev_auth_is_unreachable_and_mints_nothing_by_default() {
    // Default (production) configuration: DROME_DEV_AUTH unset → the route is
    // not even mounted, so it 404s and no synthetic account can be created.
    let srv = test_server(true);

    let (status, _b) = json_request(
        &srv.app,
        "POST",
        "/v1/auth/dev",
        None,
        json!({ "account_key": "alice" }),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::NOT_FOUND,
        "dev auth must be unreachable without DROME_DEV_AUTH=1"
    );

    // The rejected call created nothing.
    let accounts: i64 = {
        let conn = srv.state.db.lock().unwrap();
        conn.query_row("SELECT COUNT(*) FROM account", [], |r| r.get(0))
            .unwrap()
    };
    assert_eq!(accounts, 0, "no dev account may be creatable by default");
}

#[tokio::test]
async fn dev_auth_mints_a_session_that_authenticates_sync() {
    // With DROME_DEV_AUTH enabled, /v1/auth/dev mints a normal session (same
    // shape as /v1/auth/apple) that authorizes the rest of the API.
    let srv = test_server_opts(true, true);

    let (status, body) = json_request(
        &srv.app,
        "POST",
        "/v1/auth/dev",
        None,
        json!({ "account_key": "alice" }),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "dev auth must mint a session: {body}"
    );
    let token = body["access_token"]
        .as_str()
        .expect("access token")
        .to_owned();
    assert!(body["refresh_token"].as_str().is_some());
    assert!(body["account_id"].as_i64().is_some());

    // The synthetic account is keyed by "dev:" + account_key.
    {
        let conn = srv.state.db.lock().unwrap();
        let sub: String = conn
            .query_row(
                "SELECT apple_sub FROM account WHERE id = ?1",
                [body["account_id"].as_i64().unwrap()],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(sub, "dev:alice");
    }

    // The token drives a real /v1/sync round-trip: a dev session is treated
    // identically to an Apple one.
    let client = new_client();
    client
        .store
        .create_challenge(challenge_cfg("2026-06-21", at("2026-07-04", 9, 0)))
        .expect("create");
    log_mixed_day(&client.store);
    sync(&srv.app, &token, &client.store).await;

    let events: i64 = {
        let conn = srv.state.db.lock().unwrap();
        conn.query_row("SELECT COUNT(*) FROM event", [], |r| r.get(0))
            .unwrap()
    };
    assert!(
        events > 0,
        "dev session must be able to push events via sync"
    );
}

#[tokio::test]
async fn dev_auth_two_keys_are_isolated_accounts() {
    let srv = test_server_opts(true, true);

    let alice = json_request(
        &srv.app,
        "POST",
        "/v1/auth/dev",
        None,
        json!({ "account_key": "alice" }),
    )
    .await
    .1;
    let bob = json_request(
        &srv.app,
        "POST",
        "/v1/auth/dev",
        None,
        json!({ "account_key": "bob" }),
    )
    .await
    .1;

    let alice_id = alice["account_id"].as_i64().expect("alice id");
    let bob_id = bob["account_id"].as_i64().expect("bob id");
    assert_ne!(alice_id, bob_id, "distinct keys are distinct accounts");
    assert_eq!(
        {
            let conn = srv.state.db.lock().unwrap();
            conn.query_row("SELECT COUNT(*) FROM account", [], |r| r.get::<_, i64>(0))
                .unwrap()
        },
        2,
        "exactly two synthetic accounts exist"
    );

    // Isolation is real, not just distinct ids: alice pushes a challenge; bob,
    // a separate account, pulls nothing of hers.
    let alice_token = alice["access_token"].as_str().unwrap();
    let bob_token = bob["access_token"].as_str().unwrap();

    let a = new_client();
    a.store
        .create_challenge(challenge_cfg("2026-06-21", at("2026-07-04", 9, 0)))
        .expect("create");
    log_mixed_day(&a.store);
    sync(&srv.app, alice_token, &a.store).await;

    let b = new_client();
    let resp = sync(&srv.app, bob_token, &b.store).await;
    let pulled: Vec<WireEvent> =
        serde_json::from_value(resp["events"].clone()).expect("bob pulled");
    assert!(
        pulled.is_empty(),
        "bob's account must not see alice's events"
    );
    assert!(
        b.store.active_challenge().unwrap().is_none(),
        "bob has no challenge of his own"
    );
}

#[tokio::test]
async fn session_verify_refresh_and_revoke() {
    let srv = test_server(true);
    let (status, body) = json_request(
        &srv.app,
        "POST",
        "/v1/auth/apple",
        None,
        json!({ "identity_token": valid_token("sub-session") }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let access = body["access_token"].as_str().unwrap().to_owned();
    let refresh = body["refresh_token"].as_str().unwrap().to_owned();

    // Verify: an authed call succeeds with the access token.
    let (status, _b) = json_request(
        &srv.app,
        "GET",
        "/v1/entitlement",
        Some(&access),
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // A bogus token is rejected.
    let (status, _b) = json_request(
        &srv.app,
        "GET",
        "/v1/entitlement",
        Some("not-a-token"),
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    // Refresh rotates: new tokens work, the OLD access token is now invalid.
    let (status, body) = json_request(
        &srv.app,
        "POST",
        "/v1/auth/refresh",
        None,
        json!({ "refresh_token": refresh }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let new_access = body["access_token"].as_str().unwrap().to_owned();

    let (status, _b) = json_request(
        &srv.app,
        "GET",
        "/v1/entitlement",
        Some(&access),
        Value::Null,
    )
    .await;
    assert_eq!(
        status,
        StatusCode::UNAUTHORIZED,
        "old access token must be revoked on rotate"
    );
    let (status, _b) = json_request(
        &srv.app,
        "GET",
        "/v1/entitlement",
        Some(&new_access),
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // Revoke: deleting the account invalidates the session entirely.
    let (status, _b) = json_request(
        &srv.app,
        "DELETE",
        "/v1/account",
        Some(&new_access),
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _b) = json_request(
        &srv.app,
        "GET",
        "/v1/entitlement",
        Some(&new_access),
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

// --- THE BIG ONE: two-device sync round-trip -------------------------------

#[tokio::test]
async fn two_device_sync_round_trip_matches_projections() {
    let srv = test_server(true);
    let token = authenticate(&srv.app, "sub-sync").await;
    let now = at("2026-07-04", 22, 0);

    // Device A: a backfilled fixture plus a mixed live day 14.
    let a = new_client();
    a.store
        .create_challenge(challenge_cfg("2026-06-21", at("2026-07-04", 9, 0)))
        .expect("create");
    a.store
        .set_extra_enabled(JOB_EXTRA_ID.into(), true, at("2026-07-04", 9, 1))
        .expect("extra");
    let days: Vec<BackfilledDay> = (1..=13)
        .map(|i| BackfilledDay {
            date: if i <= 10 {
                format!("2026-06-{}", 20 + i)
            } else {
                format!("2026-07-{:02}", i - 10)
            },
            water: true,
            outdoor_workout: true,
            second_workout: true,
            reading: i != 13,
            diet: true,
            no_junk: true,
            photo: true,
            extra_ids: if i == 3 {
                vec![JOB_EXTRA_ID.into()]
            } else {
                vec![]
            },
        })
        .collect();
    a.store
        .backfill_days(days, at("2026-07-04", 9, 5))
        .expect("backfill");
    log_mixed_day(&a.store);

    // A syncs (push). Nothing to pull back yet.
    sync(&srv.app, &token, &a.store).await;

    // Device B syncs from empty: pulls A's config + events and applies them.
    let b = new_client();
    sync(&srv.app, &token, &b.store).await;

    for date in ["2026-06-21", "2026-06-24", "2026-07-03", "2026-07-04"] {
        assert_eq!(
            a.store.day_state(date.into(), now).expect("a day"),
            b.store.day_state(date.into(), now).expect("b day"),
            "day_state diverged on {date}"
        );
    }
    assert_eq!(
        a.store.summary(now).expect("a summary"),
        b.store.summary(now).expect("b summary")
    );
    assert_eq!(
        a.store.export_csv(now).expect("a csv"),
        b.store.export_csv(now).expect("b csv")
    );

    // Photo ref never left device A: B has the flag but no ref.
    let b_export = b.store.export_json(now).expect("b export");
    assert!(!b_export.contains("/photos/day14.jpg"));
    assert!(
        b.store
            .day_state("2026-07-04".into(), now)
            .expect("b day")
            .photo_done
    );

    // B logs more; A pulls and must match B.
    b.store
        .log_reading("Deep Work".into(), 15, at("2026-07-05", 7, 0), None)
        .expect("b read");
    b.store
        .log_water(3_800, at("2026-07-05", 8, 0), None)
        .expect("b water");
    b.store
        .log_workout(60, true, None, None, at("2026-07-05", 9, 0), None)
        .expect("b outdoor");
    b.store
        .log_workout(20, false, None, None, at("2026-07-05", 18, 0), None)
        .expect("b indoor");
    b.store
        .log_diet_ok(at("2026-07-05", 20, 0), None)
        .expect("b diet");
    b.store
        .log_no_junk_ok(at("2026-07-05", 20, 1), None)
        .expect("b nj");
    b.store
        .log_photo_done(None, at("2026-07-05", 20, 2), None)
        .expect("b photo");
    sync(&srv.app, &token, &b.store).await;
    sync(&srv.app, &token, &a.store).await;

    let later = at("2026-07-05", 22, 0);
    assert_eq!(
        a.store
            .day_state("2026-07-05".into(), later)
            .expect("a d15"),
        b.store
            .day_state("2026-07-05".into(), later)
            .expect("b d15")
    );
    assert_eq!(
        a.store.summary(later).expect("a s2"),
        b.store.summary(later).expect("b s2")
    );
    assert_eq!(
        a.store.export_csv(later).expect("a csv2"),
        b.store.export_csv(later).expect("b csv2")
    );
}

#[tokio::test]
async fn replay_of_the_same_batch_is_a_no_op() {
    let srv = test_server(true);
    let token = authenticate(&srv.app, "sub-replay").await;

    let a = new_client();
    a.store
        .create_challenge(challenge_cfg("2026-06-21", at("2026-07-04", 9, 0)))
        .expect("create");
    log_mixed_day(&a.store);

    // Capture A's first pending batch BEFORE syncing.
    let prepared = a.store.prepare_sync(CTX.into(), 10_000).unwrap();
    let config: Value = serde_json::from_str(&prepared.config_json).unwrap();
    sync(&srv.app, &token, &a.store).await;

    let count_after_first: i64 = {
        let conn = srv.state.db.lock().unwrap();
        conn.query_row("SELECT COUNT(*) FROM event", [], |r| r.get(0))
            .unwrap()
    };
    assert_eq!(count_after_first as usize, prepared.events.len());

    // Re-push the exact same batch: the server dedups by uuid — all acked, no
    // new rows inserted.
    let body = json!({
        "device_id": prepared.device_id,
        "last_server_seq": prepared.last_server_seq,
        "events": prepared.events,
        "config": config,
    });
    let (status, resp) = json_request(&srv.app, "POST", "/v1/sync", Some(&token), body).await;
    assert_eq!(status, StatusCode::OK);
    let acked: Vec<String> = serde_json::from_value(resp["acked_uuids"].clone()).unwrap();
    assert_eq!(
        acked.len(),
        prepared.events.len(),
        "every replayed uuid is still acked"
    );

    let count_after_replay: i64 = {
        let conn = srv.state.db.lock().unwrap();
        conn.query_row("SELECT COUNT(*) FROM event", [], |r| r.get(0))
            .unwrap()
    };
    assert_eq!(
        count_after_replay, count_after_first,
        "replay inserted nothing"
    );
}

#[tokio::test]
async fn one_active_challenge_conflict_archives_the_loser() {
    let srv = test_server(true);
    let token = authenticate(&srv.app, "sub-conflict").await;

    // The REALISTIC split-brain: sync order and creation time are independent.
    // Winner is created EARLIER (10:00) and synced FIRST (first-active-wins),
    // but the loser is created LATER (12:00) so its config LWW stamp is NEWER.
    // Pure LWW would refuse to adopt the winner (the older stamp loses) and the
    // loser would keep its own active challenge forever — a permanent
    // split-brain. Adoption must be driven by the server's conflict signal, not
    // LWW. (Reverse of the artificial winner-created-later tuning that hid this.)
    let winner = new_client();
    winner
        .store
        .create_challenge(challenge_cfg("2026-06-21", at("2026-07-04", 10, 0)))
        .expect("winner challenge");
    let winner_id = winner.store.active_challenge().unwrap().unwrap().id;
    sync(&srv.app, &token, &winner.store).await;

    // Loser: a DIFFERENT active challenge, created LATER, synced second.
    let loser = new_client();
    loser
        .store
        .create_challenge(challenge_cfg("2026-06-01", at("2026-07-04", 12, 0)))
        .expect("loser challenge");
    let loser_id = loser.store.active_challenge().unwrap().unwrap().id;
    assert_ne!(winner_id, loser_id);

    let resp = sync(&srv.app, &token, &loser.store).await;

    // The response tells the loser its challenge was archived; the winner id
    // is reported.
    let conflict = &resp["active_challenge_conflict"];
    assert_eq!(conflict["archived_challenge_id"], json!(loser_id));
    assert_eq!(conflict["winner_challenge_id"], json!(winner_id));

    // Server: the account's active challenge is the winner; the loser's
    // challenge slot is stored with the sync_conflict label.
    {
        let conn = srv.state.db.lock().unwrap();
        let active: String = conn
            .query_row(
                "SELECT active_challenge_id FROM account WHERE apple_sub = 'sub-conflict'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(active, winner_id);
        let conflicted: i64 = conn
            .query_row(
                "SELECT sync_conflict FROM config_slot WHERE slot = 'challenge' AND challenge_id = ?1",
                [&loser_id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(conflicted, 1);
    }

    // The loser store pulled the winner and adopted it as its active challenge.
    let loser_active = loser.store.active_challenge().unwrap().unwrap();
    assert_eq!(loser_active.id, winner_id);
    assert!(loser_active.active);
}

fn prepare_first_sync_with_water(start_date: &str, now: LocalInstant, ml: i64) -> PreparedSync {
    let client = new_client();
    client
        .store
        .create_challenge(challenge_cfg(start_date, now))
        .expect("create challenge");
    client.store.log_water(ml, now, None).expect("log water");
    client
        .store
        .prepare_sync(CTX.into(), 10)
        .expect("prepare sync")
}

#[tokio::test]
async fn overlapping_first_syncs_keep_the_first_committed_challenge() {
    let srv = test_server(true);
    let winner_token = authenticate(&srv.app, "sub-overlap").await;
    let loser_token = authenticate(&srv.app, "sub-overlap").await;

    let winner = prepare_first_sync_with_water("2026-06-21", at("2026-07-04", 10, 0), 2_000);
    let winner_body = sync_request_body(&winner);
    let loser = prepare_first_sync_with_water("2026-06-01", at("2026-07-04", 12, 0), 999);
    let loser_body = sync_request_body(&loser);

    let (status, response) = sync_with_paused_body(&srv.app, &loser_token, loser_body, async {
        let (status, response) = json_request(
            &srv.app,
            "POST",
            "/v1/sync",
            Some(&winner_token),
            winner_body.clone(),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "first sync failed: {response}");
        assert!(response["active_challenge_conflict"].is_null());
    })
    .await;

    assert_eq!(status, StatusCode::OK, "later sync failed: {response}");
    assert_eq!(response["acked_uuids"], json!([loser.events[0].uuid]));
    assert_eq!(
        response["active_challenge_conflict"],
        json!({
            "archived_challenge_id": loser.events[0].challenge_id,
            "winner_challenge_id": winner.events[0].challenge_id,
        }),
        "the later exchange must report the first committed challenge as winner"
    );
    assert_eq!(response["config"], winner_body["config"]);
    assert_eq!(response["events"], winner_body["events"]);
    assert_eq!(response["new_last_server_seq"], 2);

    let fresh = new_client();
    let fresh_response = sync(&srv.app, &winner_token, &fresh.store).await;
    assert_eq!(fresh_response["config"], winner_body["config"]);
    assert_eq!(fresh_response["events"], winner_body["events"]);
}

#[tokio::test]
async fn sync_rejects_account_deleted_after_authentication() {
    let srv = test_server(true);
    let token = authenticate(&srv.app, "sub-delete-during-sync").await;
    let prepared = prepare_first_sync_with_water("2026-06-21", at("2026-07-04", 10, 0), 2_000);
    let body = sync_request_body(&prepared);

    let (status, response) = sync_with_paused_body(&srv.app, &token, body, async {
        let (status, response) =
            json_request(&srv.app, "DELETE", "/v1/account", Some(&token), Value::Null).await;
        assert_eq!(status, StatusCode::NO_CONTENT, "delete failed: {response}");
    })
    .await;

    assert_eq!(
        status,
        StatusCode::UNAUTHORIZED,
        "deleted account: {response}"
    );
    assert_eq!(response["error"], "bad_session");
}

#[tokio::test]
async fn archived_loser_events_never_propagate() {
    let srv = test_server(true);
    let token = authenticate(&srv.app, "sub-orphan").await;

    // Winner: an active challenge with a logged event, synced first.
    let winner = new_client();
    winner
        .store
        .create_challenge(challenge_cfg("2026-06-21", at("2026-07-04", 10, 0)))
        .expect("winner challenge");
    let winner_id = winner.store.active_challenge().unwrap().unwrap().id;
    winner
        .store
        .log_water(2_000, at("2026-07-04", 8, 0), None)
        .expect("winner water");
    sync(&srv.app, &token, &winner.store).await;

    // Loser: a DIFFERENT active challenge with ITS OWN logged events, synced
    // second (it loses the one-active-challenge race and adopts the winner).
    let loser = new_client();
    loser
        .store
        .create_challenge(challenge_cfg("2026-06-01", at("2026-07-04", 12, 0)))
        .expect("loser challenge");
    let loser_id = loser.store.active_challenge().unwrap().unwrap().id;
    loser
        .store
        .log_water(999, at("2026-07-04", 9, 0), None)
        .expect("loser water");
    loser
        .store
        .log_reading("Other Book".into(), 5, at("2026-07-04", 10, 0), None)
        .expect("loser read");
    let resp = sync(&srv.app, &token, &loser.store).await;
    assert!(
        resp["active_challenge_conflict"].is_object(),
        "loser must lose the race"
    );

    // A THIRD, fresh device pulls: it may receive ONLY the winner's events.
    // The loser's events reference an archived challenge whose config is not
    // pullable — propagating them would seed every device with dead orphans.
    let third = new_client();
    let resp3 = sync(&srv.app, &token, &third.store).await;
    let pulled: Vec<WireEvent> =
        serde_json::from_value(resp3["events"].clone()).expect("third pulled");
    assert!(
        !pulled.is_empty(),
        "third device pulled the winner's real events"
    );
    for e in &pulled {
        assert_eq!(
            e.challenge_id, winner_id,
            "only the active challenge's events propagate"
        );
        assert_ne!(e.challenge_id, loser_id, "archived-loser event leaked");
    }

    // The third device converges to the winner's projection (999 ml never
    // reaches it; the winner's 2000 ml does).
    let now = at("2026-07-04", 22, 0);
    let third_day = third
        .store
        .day_state("2026-07-04".into(), now)
        .expect("third");
    assert_eq!(third_day.water_ml, 2_000);
    assert_eq!(
        third_day,
        winner
            .store
            .day_state("2026-07-04".into(), now)
            .expect("winner day")
    );
}

#[tokio::test]
async fn heavy_first_sync_drains_across_capped_pulls() {
    // A device that has never synced pulls the account's whole history. The
    // server caps each pull (PULL_LIMIT) and flags `more`, so a >cap history is
    // drained over several round-trips instead of one giant batch — the client
    // re-triggers while `more` is set. Convergence must still be exact.
    let srv = test_server(true);
    let token = authenticate(&srv.app, "sub-heavy").await;

    let a = new_client();
    a.store
        .create_challenge(challenge_cfg("2026-06-21", at("2026-07-04", 9, 0)))
        .expect("create");
    // Comfortably over the 500-event pull cap so the first pull is capped.
    for _ in 0..550 {
        a.store
            .log_water(100, at("2026-07-04", 8, 0), None)
            .expect("water");
    }
    sync(&srv.app, &token, &a.store).await;

    // Device B drains: each capped round-trip sets `more`; loop until caught up.
    let b = new_client();
    let mut rounds = 0;
    loop {
        let resp = sync(&srv.app, &token, &b.store).await;
        rounds += 1;
        assert!(rounds < 10, "drain must terminate");
        if !resp["more"].as_bool().unwrap_or(false) {
            break;
        }
    }
    assert!(
        rounds >= 2,
        "a >cap history must take multiple capped pulls to drain"
    );

    let now = at("2026-07-04", 22, 0);
    assert_eq!(
        a.store.day_state("2026-07-04".into(), now).expect("a day"),
        b.store.day_state("2026-07-04".into(), now).expect("b day"),
        "B must converge to A after draining every capped pull"
    );
}

#[tokio::test]
async fn reset_device_recovers_its_own_history() {
    let srv = test_server(true);
    let token = authenticate(&srv.app, "sub-reset").await;

    let a = new_client();
    a.store
        .create_challenge(challenge_cfg("2026-06-21", at("2026-07-04", 9, 0)))
        .expect("create");
    a.store
        .log_water(2_000, at("2026-07-04", 8, 0), None)
        .expect("water");
    a.store
        .log_reading("Deep Work".into(), 20, at("2026-07-04", 20, 0), None)
        .expect("read");
    sync(&srv.app, &token, &a.store).await;

    let now = at("2026-07-04", 22, 0);
    let before = a.store.day_state("2026-07-04".into(), now).expect("before");
    assert_eq!(before.water_ml, 2_000);
    assert_eq!(before.reading_pages, 20);

    // Local "Start over" wipes everything, but the device keeps re-syncing the
    // SAME account. The server's pull excludes a device's own pushed events, so
    // recovery hinges on the reset re-minting the device id.
    a.store.reset_all_data().expect("reset");
    assert!(a.store.active_challenge().unwrap().is_none());
    assert_eq!(
        a.store
            .prepare_sync(CTX.into(), 10_000)
            .expect("pending")
            .events
            .len(),
        0,
        "reset leaves an empty local log"
    );

    sync(&srv.app, &token, &a.store).await;

    // The device recovered its OWN server-held config and events.
    let after = a.store.day_state("2026-07-04".into(), now).expect("after");
    assert_eq!(
        after.water_ml, before.water_ml,
        "reset device must recover its own water"
    );
    assert_eq!(after, before, "reset device must recover its full day");
}

#[tokio::test]
async fn refresh_rejects_expired_session() {
    let srv = test_server(true);
    let (status, body) = json_request(
        &srv.app,
        "POST",
        "/v1/auth/apple",
        None,
        json!({ "identity_token": valid_token("sub-refresh-exp") }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let refresh = body["refresh_token"].as_str().unwrap().to_owned();

    // The session has already expired (its 30-day window elapsed).
    {
        let conn = srv.state.db.lock().unwrap();
        conn.execute("UPDATE session SET expires_at_epoch = 1", [])
            .unwrap();
    }

    // An expired refresh token must NOT rotate into a brand-new session, or the
    // TTL bounds nothing and a leaked token is a permanent credential.
    let (status, _b) = json_request(
        &srv.app,
        "POST",
        "/v1/auth/refresh",
        None,
        json!({ "refresh_token": refresh }),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::UNAUTHORIZED,
        "expired refresh token must not mint a fresh session"
    );
}

#[tokio::test]
async fn public_auth_is_ip_rate_limited() {
    let srv = test_server_with_clock(true, 1_700_000_000);

    // Hammer /v1/auth/apple from ONE IP with garbage tokens (each rejected fast
    // but still consuming an IP token). Once the bucket drains, the IP is 429'd
    // before the handler runs — the anonymous surface has backpressure.
    let mut saw_429 = false;
    for _ in 0..140 {
        let (status, _b) = json_request_from_peer(
            &srv.app,
            "/v1/auth/apple",
            "203.0.113.7:12345".parse().unwrap(),
            &[],
            json!({ "identity_token": "garbage" }),
        )
        .await;
        if status == StatusCode::TOO_MANY_REQUESTS {
            saw_429 = true;
            break;
        }
    }
    assert!(
        saw_429,
        "a single IP must be throttled on the anonymous auth surface"
    );

    // A DIFFERENT IP is unaffected (per-IP isolation): its garbage token is
    // processed to a 401, not blanket-429'd.
    let (status, _b) = json_request_from_peer(
        &srv.app,
        "/v1/auth/apple",
        "198.51.100.42:12345".parse().unwrap(),
        &[],
        json!({ "identity_token": "garbage" }),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::UNAUTHORIZED,
        "a fresh IP must not be throttled"
    );
}

fn exhaust_auth_bucket(state: &drome_server::AppState, ip: &str) {
    let ip = ip.parse().unwrap();
    for _ in 0..120 {
        state.check_auth_ip_rate_limit(Some(ip)).unwrap();
    }
}

#[tokio::test]
async fn public_auth_forwarded_address_requires_a_trusted_peer() {
    for trusted_proxy in [None, Some("192.0.2.1".parse().unwrap())] {
        let srv = test_server_with_clock(true, 1_700_000_000);
        let app =
            drome_server::build_router(srv.state.clone().with_trusted_proxy_ip(trusted_proxy));
        exhaust_auth_bucket(&srv.state, "127.0.0.1");
        let (status, _) = json_request_from_peer(
            &app,
            "/v1/auth/apple",
            "127.0.0.1:12345".parse().unwrap(),
            &["192.0.2.10"],
            json!({"identity_token": "invalid-test-token"}),
        )
        .await;
        assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    }
}

#[tokio::test]
async fn public_auth_uses_the_address_appended_by_the_proxy() {
    let srv = test_server_with_clock(true, 1_700_000_000);
    let state = srv
        .state
        .clone()
        .with_trusted_proxy_ip(Some("192.0.2.1".parse().unwrap()));
    let app = drome_server::build_router(state);
    exhaust_auth_bucket(&srv.state, "2001:db8::5");
    for forwarded in [
        &["203.0.113.12, 2001:0db8::5"][..],
        &["192.0.2.10", "203.0.113.12, 2001:0db8::5"][..],
    ] {
        let (status, _) = json_request_from_peer(
            &app,
            "/v1/auth/apple",
            "192.0.2.1:12345".parse().unwrap(),
            forwarded,
            json!({"identity_token": "invalid-test-token"}),
        )
        .await;
        assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    }

    exhaust_auth_bucket(&srv.state, "192.0.2.1");
    let (status, _) = json_request_from_peer(
        &app,
        "/v1/auth/apple",
        "192.0.2.1:12345".parse().unwrap(),
        &["192.0.2.10, invalid-ip"],
        json!({"identity_token": "invalid-test-token"}),
    )
    .await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
}

#[tokio::test]
async fn entitlement_gate_flips_with_the_env() {
    // Beta OFF, no entitlement row: sync is blocked, but auth + entitlement
    // status + account delete still work.
    let srv = test_server(false);
    let token = authenticate(&srv.app, "sub-ent").await;

    let (status, body) = json_request(
        &srv.app,
        "GET",
        "/v1/entitlement",
        Some(&token),
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["entitled"], json!(false));

    let (status, _b) = json_request(
        &srv.app,
        "POST",
        "/v1/sync",
        Some(&token),
        json!({ "device_id": "dev-1", "last_server_seq": 0, "events": [], "config": {} }),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::PAYMENT_REQUIRED,
        "sync must be gated when not entitled"
    );

    // Beta ON: the same call passes.
    let srv_on = test_server(true);
    let token_on = authenticate(&srv_on.app, "sub-ent").await;
    let (status, body) = json_request(
        &srv_on.app,
        "GET",
        "/v1/entitlement",
        Some(&token_on),
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["entitled"], json!(true));
    let (status, _b) = json_request(
        &srv_on.app,
        "POST",
        "/v1/sync",
        Some(&token_on),
        json!({ "device_id": "dev-1", "last_server_seq": 0, "events": [], "config": {} }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
}

#[tokio::test]
async fn delete_account_leaves_no_rows() {
    let srv = test_server(true);
    let token = authenticate(&srv.app, "sub-delete").await;

    let a = new_client();
    a.store
        .create_challenge(challenge_cfg("2026-06-21", at("2026-07-04", 9, 0)))
        .expect("create");
    log_mixed_day(&a.store);
    sync(&srv.app, &token, &a.store).await;

    // Rows exist before deletion.
    {
        let conn = srv.state.db.lock().unwrap();
        let events: i64 = conn
            .query_row("SELECT COUNT(*) FROM event", [], |r| r.get(0))
            .unwrap();
        assert!(events > 0);
    }

    let (status, _b) =
        json_request(&srv.app, "DELETE", "/v1/account", Some(&token), Value::Null).await;
    assert_eq!(status, StatusCode::NO_CONTENT);

    let conn = srv.state.db.lock().unwrap();
    for table in [
        "account",
        "event",
        "config_slot",
        "session",
        "membership",
        "entitlement",
    ] {
        let count: i64 = conn
            .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 0, "{table} still had rows after account deletion");
    }
}

// --- groups -----------------------------------------------------------------

/// Authenticate a sub and return (access_token, account_id).
async fn auth_account(app: &axum::Router, sub: &str) -> (String, i64) {
    let (status, body) = json_request(
        app,
        "POST",
        "/v1/auth/apple",
        None,
        json!({ "identity_token": valid_token(sub) }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "auth failed: {body}");
    (
        body["access_token"].as_str().expect("token").to_owned(),
        body["account_id"].as_i64().expect("account id"),
    )
}

/// Create a group; returns (group_id, invite_code).
async fn create_group(
    app: &axum::Router,
    token: &str,
    name: &str,
    display: &str,
) -> (String, String) {
    let (status, body) = json_request(
        app,
        "POST",
        "/v1/groups",
        Some(token),
        json!({ "name": name, "display_name": display }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "create group failed: {body}");
    (
        body["id"].as_str().expect("group id").to_owned(),
        body["invite_code"]
            .as_str()
            .expect("invite code")
            .to_owned(),
    )
}

/// A challenge cfg carrying sentinel strings in every field the group surface
/// must NEVER leak (diet text, book title). Start day 2026-06-21 → day 14 on
/// 2026-07-04.
fn sentinel_cfg() -> NewChallenge {
    NewChallenge {
        ruleset: RulesetKind::Flexible,
        start_date: "2026-06-21".into(),
        length_days: 75,
        day_cutoff_minutes: 240,
        waking_start_minutes: 420,
        waking_end_minutes: 1320,
        initial_water_goal_ml: GALLON_ML,
        diet_description: Some("SENTINELDIET_carnivore_only".into()),
        current_book: Some("SENTINELBOOK_deepwork".into()),
        created_at: at("2026-07-04", 9, 0),
    }
}

/// Logs a fully-complete day 14 whose payloads carry sentinels (note, photo
/// ref, book title) and distinctive water amounts, with the weekly job extra
/// enabled + done.
fn log_sentinel_day(store: &DromeStore) {
    store
        .set_extra_enabled(JOB_EXTRA_ID.into(), true, at("2026-07-04", 9, 1))
        .expect("enable extra");
    let d = "2026-07-04";
    store.log_water(1_234, at(d, 8, 0), None).expect("water");
    store.log_water(2_601, at(d, 9, 0), None).expect("water2");
    store
        .log_workout(
            45,
            true,
            Some("SENTINELNOTE_shin_splints".into()),
            None,
            at(d, 9, 30),
            None,
        )
        .expect("outdoor");
    store
        .log_workout(30, false, None, None, at(d, 18, 0), None)
        .expect("indoor");
    store
        .log_reading("SENTINELBOOK_deepwork".into(), 20, at(d, 20, 0), None)
        .expect("read");
    store.log_diet_ok(at(d, 20, 5), None).expect("diet");
    store.log_no_junk_ok(at(d, 20, 6), None).expect("no junk");
    store
        .log_photo_done(
            Some("SENTINELPHOTO_/private/day14.jpg".into()),
            at(d, 20, 7),
            None,
        )
        .expect("photo");
    store
        .log_extra_done(JOB_EXTRA_ID.into(), at(d, 21, 0), None)
        .expect("extra");
}

#[tokio::test]
async fn groups_require_auth() {
    let srv = test_server(true);
    for (method, uri) in [
        ("POST", "/v1/groups"),
        ("GET", "/v1/groups"),
        ("POST", "/v1/groups/join"),
        ("GET", "/v1/groups/abc"),
        ("POST", "/v1/groups/abc/leave"),
        ("POST", "/v1/groups/abc/nudge"),
        ("GET", "/v1/nudges"),
    ] {
        let (status, _b) = json_request(&srv.app, method, uri, None, json!({})).await;
        assert_eq!(
            status,
            StatusCode::UNAUTHORIZED,
            "{method} {uri} must require auth"
        );
    }
}

#[tokio::test]
async fn create_and_join_by_code() {
    let srv = test_server(true);
    let (alice, _aid) = auth_account(&srv.app, "sub-alice").await;
    let (bob, _bid) = auth_account(&srv.app, "sub-bob").await;

    let (gid, code) = create_group(&srv.app, &alice, "Summer Crew", "Alice").await;

    // Bob joins by code.
    let (status, body) = json_request(
        &srv.app,
        "POST",
        "/v1/groups/join",
        Some(&bob),
        json!({ "invite_code": code, "display_name": "Bob" }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "join failed: {body}");
    assert_eq!(body["id"], json!(gid));

    // Bob's group list shows the group with member_count 2 and HIS display name.
    let (status, body) = json_request(&srv.app, "GET", "/v1/groups", Some(&bob), Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    let groups = body["groups"].as_array().expect("groups array");
    assert_eq!(groups.len(), 1);
    assert_eq!(groups[0]["id"], json!(gid));
    assert_eq!(groups[0]["member_count"], json!(2));
    assert_eq!(groups[0]["my_display_name"], json!("Bob"));

    // Re-joining is idempotent and updates the display name (no second row).
    let (status, _b) = json_request(
        &srv.app,
        "POST",
        "/v1/groups/join",
        Some(&bob),
        json!({ "invite_code": code, "display_name": "Bobby" }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (_s, body) = json_request(&srv.app, "GET", "/v1/groups", Some(&bob), Value::Null).await;
    assert_eq!(
        body["groups"][0]["member_count"],
        json!(2),
        "re-join must not add a row"
    );
    assert_eq!(body["groups"][0]["my_display_name"], json!("Bobby"));
}

#[tokio::test]
async fn join_with_invalid_code_is_404() {
    let srv = test_server(true);
    let (alice, _aid) = auth_account(&srv.app, "sub-alice").await;
    let (status, _b) = json_request(
        &srv.app,
        "POST",
        "/v1/groups/join",
        Some(&alice),
        json!({ "invite_code": "ZZZZZZZZ", "display_name": "Alice" }),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "an invalid code must 404");
}

#[tokio::test]
async fn non_member_group_access_is_404_no_leak() {
    let srv = test_server(true);
    let (alice, _aid) = auth_account(&srv.app, "sub-alice").await;
    let (carol, _carol_id) = auth_account(&srv.app, "sub-carol").await;

    let (gid, _code) = create_group(&srv.app, &alice, "Private", "Alice").await;

    // Carol is not a member: GET the group → 404 (identical to a nonexistent
    // group, so she can't even confirm it exists).
    let (status, _b) = json_request(
        &srv.app,
        "GET",
        &format!("/v1/groups/{gid}"),
        Some(&carol),
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _b) = json_request(
        &srv.app,
        "GET",
        "/v1/groups/totally-made-up-id",
        Some(&carol),
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // Carol nudging into the group → 404 (no leak that the group or members
    // exist). She's not a member, so require_membership 404s before the handle
    // is ever resolved.
    let (status, _b) = json_request(
        &srv.app,
        "POST",
        &format!("/v1/groups/{gid}/nudge"),
        Some(&carol),
        json!({ "to_member_handle": "deadbeefdeadbeefdeadbeefdeadbeef" }),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // Leaving a group she isn't in → 404.
    let (status, _b) = json_request(
        &srv.app,
        "POST",
        &format!("/v1/groups/{gid}/leave"),
        Some(&carol),
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

/// THE PRIVACY TEST: a member with a rich, sensitive day exposes ONLY the
/// allowed fields — no photo ref, note text, diet description, water amount, or
/// the extra's name/id.
#[tokio::test]
async fn group_member_dto_exposes_only_safe_fields() {
    let now = at("2026-07-04", 22, 0);
    let srv = test_server_with_clock(true, now.epoch_secs);
    let (alice, _alice_id) = auth_account(&srv.app, "sub-alice").await;
    let (gid, _code) = create_group(&srv.app, &alice, "Crew", "Alice").await;

    // Alice syncs a sensitive, fully-complete day 14.
    let a = new_client();
    a.store.create_challenge(sentinel_cfg()).expect("create");
    log_sentinel_day(&a.store);
    sync(&srv.app, &alice, &a.store).await;

    let (status, body) = json_request(
        &srv.app,
        "GET",
        &format!("/v1/groups/{gid}"),
        Some(&alice),
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "get group failed: {body}");

    let members = body["members"].as_array().expect("members");
    // Alice is the caller and the sole member: her DTO is the one flagged
    // is_self. The DTO carries an opaque per-group handle, never the account id.
    let dto = members
        .iter()
        .find(|m| m["is_self"] == json!(true))
        .expect("alice's DTO");

    // Exactly the allowed top-level keys — nothing else.
    let mut keys: Vec<&str> = dto
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    keys.sort();
    assert_eq!(
        keys,
        vec![
            "current_run",
            "day_index",
            "display_name",
            "is_active",
            "is_self",
            "member_handle",
            "tasks",
            "weekly_extra_done",
        ],
        "unexpected keys in member DTO: {dto}"
    );
    // The global account id must NOT appear as a key (it would let a co-present
    // observer correlate the same person across groups).
    assert!(
        dto.get("account_id").is_none(),
        "member DTO must not carry the global account id"
    );
    // Exactly the seven task keys.
    let mut tkeys: Vec<&str> = dto["tasks"]
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    tkeys.sort();
    assert_eq!(
        tkeys,
        vec![
            "diet",
            "no_junk",
            "outdoor_workout",
            "photo",
            "reading",
            "second_workout",
            "water",
        ]
    );

    // The values are the honest projection: day 14, all tasks done, weekly done.
    assert_eq!(dto["day_index"], json!(14));
    assert_eq!(dto["is_active"], json!(true));
    for t in [
        "water",
        "outdoor_workout",
        "second_workout",
        "reading",
        "diet",
        "no_junk",
        "photo",
    ] {
        assert_eq!(dto["tasks"][t], json!(true), "task {t} should be done");
    }
    assert_eq!(dto["weekly_extra_done"], json!(true));

    // NOTHING sensitive leaked. Every one of these is present in Alice's synced
    // data (config diet/book, event note/photo-ref, water ml, the extra id).
    // Scan with the random opaque handle removed: a random hex handle could
    // coincidentally contain a forbidden digit-substring yet carries no
    // sensitive data by construction.
    let mut sanitized = dto.clone();
    sanitized.as_object_mut().unwrap().remove("member_handle");
    let serialized = sanitized.to_string();
    for forbidden in [
        "SENTINELDIET_carnivore_only",
        "SENTINELBOOK_deepwork",
        "SENTINELNOTE_shin_splints",
        "SENTINELPHOTO",
        "day14.jpg",
        "1234", // a water amount
        "2601", // the other water amount
        "3835", // their sum
        "job_application",
        "job", // the extra's id/name must never appear
        "Apply to a job",
        "photo_ref",
        "diet_description",
        "water_ml",
    ] {
        assert!(
            !serialized.contains(forbidden),
            "member DTO leaked {forbidden:?}: {serialized}"
        );
    }
}

#[tokio::test]
async fn two_members_see_each_other_third_is_404() {
    let now = at("2026-07-04", 22, 0);
    let srv = test_server_with_clock(true, now.epoch_secs);
    let (alice, _alice_id) = auth_account(&srv.app, "sub-alice").await;
    let (bob, _bob_id) = auth_account(&srv.app, "sub-bob").await;
    let (carol, _cid) = auth_account(&srv.app, "sub-carol").await;

    let (gid, code) = create_group(&srv.app, &alice, "Crew", "Alice").await;
    let (status, _b) = json_request(
        &srv.app,
        "POST",
        "/v1/groups/join",
        Some(&bob),
        json!({ "invite_code": code, "display_name": "Bob" }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // Both sync an active challenge, so both are is_active with day fields.
    let a = new_client();
    a.store.create_challenge(sentinel_cfg()).expect("a create");
    log_sentinel_day(&a.store);
    sync(&srv.app, &alice, &a.store).await;

    let b = new_client();
    b.store.create_challenge(sentinel_cfg()).expect("b create");
    b.store
        .log_water(500, at("2026-07-04", 8, 0), None)
        .expect("b water");
    sync(&srv.app, &bob, &b.store).await;

    // Alice sees both members.
    let (status, body) = json_request(
        &srv.app,
        "GET",
        &format!("/v1/groups/{gid}"),
        Some(&alice),
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let members = body["members"].as_array().expect("members");
    assert_eq!(members.len(), 2);
    // Members are identified by display name + opaque handle, never account id.
    let names: Vec<&str> = members
        .iter()
        .filter_map(|m| m["display_name"].as_str())
        .collect();
    assert!(names.contains(&"Alice") && names.contains(&"Bob"));
    // Exactly one member is flagged is_self for the caller (Alice); the handles
    // are distinct opaque strings and no global account id is present.
    let self_count = members
        .iter()
        .filter(|m| m["is_self"] == json!(true))
        .count();
    assert_eq!(self_count, 1, "exactly the caller is is_self");
    for m in members {
        assert!(
            m["member_handle"].as_str().is_some_and(|h| !h.is_empty()),
            "every member carries an opaque handle"
        );
        assert!(
            m.get("account_id").is_none(),
            "no global account id on the wire"
        );
        assert_eq!(
            m["is_active"],
            json!(true),
            "both synced an active challenge"
        );
    }
    // Bob (a member) can read the group too.
    let (status, _b) = json_request(
        &srv.app,
        "GET",
        &format!("/v1/groups/{gid}"),
        Some(&bob),
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // Carol (not a member) → 404.
    let (status, _b) = json_request(
        &srv.app,
        "GET",
        &format!("/v1/groups/{gid}"),
        Some(&carol),
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn member_without_active_challenge_is_inactive() {
    let srv = test_server(true);
    let (alice, _aid) = auth_account(&srv.app, "sub-alice").await;
    let (bob, _bob_id) = auth_account(&srv.app, "sub-bob").await;

    let (gid, code) = create_group(&srv.app, &alice, "Crew", "Alice").await;
    let (status, _b) = json_request(
        &srv.app,
        "POST",
        "/v1/groups/join",
        Some(&bob),
        json!({ "invite_code": code, "display_name": "Bob" }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // Bob never synced a challenge → inactive, with NO day fields.
    let (status, body) = json_request(
        &srv.app,
        "GET",
        &format!("/v1/groups/{gid}"),
        Some(&alice),
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let bob_dto = body["members"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["display_name"] == json!("Bob"))
        .expect("bob dto");
    assert_eq!(bob_dto["is_active"], json!(false));
    assert!(
        bob_dto.get("day_index").is_none(),
        "inactive member exposes no day fields"
    );
    assert!(bob_dto.get("tasks").is_none());
    assert_eq!(bob_dto["display_name"], json!("Bob"));
}

#[tokio::test]
async fn nudge_delivered_once_then_seen_and_rate_limited() {
    let srv = test_server(true);
    let (alice, _aid) = auth_account(&srv.app, "sub-alice").await;
    let (bob, _bob_id) = auth_account(&srv.app, "sub-bob").await;

    let (gid, code) = create_group(&srv.app, &alice, "Crew", "AliceDisplay").await;
    let (status, _b) = json_request(
        &srv.app,
        "POST",
        "/v1/groups/join",
        Some(&bob),
        json!({ "invite_code": code, "display_name": "Bob" }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // Alice reads the group to learn Bob's opaque per-group handle (the only
    // member id on the wire — the global account id is never exposed).
    let (_s, body) = json_request(
        &srv.app,
        "GET",
        &format!("/v1/groups/{gid}"),
        Some(&alice),
        Value::Null,
    )
    .await;
    let bob_handle = body["members"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["display_name"] == json!("Bob"))
        .and_then(|m| m["member_handle"].as_str())
        .expect("bob's handle")
        .to_owned();
    let alice_handle = body["members"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["is_self"] == json!(true))
        .and_then(|m| m["member_handle"].as_str())
        .expect("alice's handle")
        .to_owned();

    // Nudging your OWN handle → 400 (you can't nudge yourself).
    let (status, _b) = json_request(
        &srv.app,
        "POST",
        &format!("/v1/groups/{gid}/nudge"),
        Some(&alice),
        json!({ "to_member_handle": alice_handle }),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "self-nudge is rejected");

    // An unknown handle → 404 (reveals nothing).
    let (status, _b) = json_request(
        &srv.app,
        "POST",
        &format!("/v1/groups/{gid}/nudge"),
        Some(&alice),
        json!({ "to_member_handle": "deadbeefdeadbeefdeadbeefdeadbeef" }),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "unknown handle is 404");

    // Alice nudges Bob by his handle.
    let (status, _b) = json_request(
        &srv.app,
        "POST",
        &format!("/v1/groups/{gid}/nudge"),
        Some(&alice),
        json!({ "to_member_handle": bob_handle }),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT, "nudge should be created");

    // Immediately nudging again → 429 (rate limited per from/to/group).
    let (status, _b) = json_request(
        &srv.app,
        "POST",
        &format!("/v1/groups/{gid}/nudge"),
        Some(&alice),
        json!({ "to_member_handle": bob_handle }),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::TOO_MANY_REQUESTS,
        "a rapid re-nudge is throttled"
    );

    // Bob receives it once: only Alice's display name + the group name, no content.
    let (status, body) = json_request(&srv.app, "GET", "/v1/nudges", Some(&bob), Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    let nudges = body["nudges"].as_array().expect("nudges");
    assert_eq!(nudges.len(), 1);
    assert_eq!(nudges[0]["from_display_name"], json!("AliceDisplay"));
    assert_eq!(nudges[0]["group_name"], json!("Crew"));
    let mut nkeys: Vec<&str> = nudges[0]
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    nkeys.sort();
    assert_eq!(
        nkeys,
        vec!["from_display_name", "group_name"],
        "nudge carries no content"
    );

    // Delivered once: a second poll is empty (they were marked seen).
    let (status, body) = json_request(&srv.app, "GET", "/v1/nudges", Some(&bob), Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        body["nudges"].as_array().unwrap().len(),
        0,
        "nudges deliver once"
    );
}

#[tokio::test]
async fn last_member_leave_deletes_the_group() {
    let srv = test_server(true);
    let (alice, _aid) = auth_account(&srv.app, "sub-alice").await;
    let (bob, _bid) = auth_account(&srv.app, "sub-bob").await;

    let (gid, code) = create_group(&srv.app, &alice, "Crew", "Alice").await;
    let (status, _b) = json_request(
        &srv.app,
        "POST",
        "/v1/groups/join",
        Some(&bob),
        json!({ "invite_code": code, "display_name": "Bob" }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // Alice leaves: two members → one, the group survives.
    let (status, _b) = json_request(
        &srv.app,
        "POST",
        &format!("/v1/groups/{gid}/leave"),
        Some(&alice),
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let group_rows: i64 = {
        let conn = srv.state.db.lock().unwrap();
        conn.query_row("SELECT COUNT(*) FROM groups WHERE id = ?1", [&gid], |r| {
            r.get(0)
        })
        .unwrap()
    };
    assert_eq!(group_rows, 1, "group survives while Bob remains");

    // Bob leaves: last member out → the group is deleted.
    let (status, _b) = json_request(
        &srv.app,
        "POST",
        &format!("/v1/groups/{gid}/leave"),
        Some(&bob),
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let conn = srv.state.db.lock().unwrap();
    let group_rows: i64 = conn
        .query_row("SELECT COUNT(*) FROM groups WHERE id = ?1", [&gid], |r| {
            r.get(0)
        })
        .unwrap();
    assert_eq!(group_rows, 0, "last-member leave deletes the group");
    let membership_rows: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM membership WHERE group_id = ?1",
            [&gid],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(membership_rows, 0);
}

/// A synced complete day (13 backfilled + a full live day 14) derives all task
/// booleans true with the right day index and run.
#[tokio::test]
async fn synced_complete_day_derives_all_tasks_true() {
    let now = at("2026-07-04", 22, 0);
    let srv = test_server_with_clock(true, now.epoch_secs);
    let (alice, _alice_id) = auth_account(&srv.app, "sub-alice").await;
    let (gid, _code) = create_group(&srv.app, &alice, "Crew", "Alice").await;

    let a = new_client();
    a.store
        .create_challenge(challenge_cfg("2026-06-21", at("2026-07-04", 9, 0)))
        .expect("create");
    a.store
        .set_extra_enabled(JOB_EXTRA_ID.into(), true, at("2026-07-04", 9, 1))
        .expect("enable extra");
    // Days 1..=13 fully complete via backfill.
    let days: Vec<BackfilledDay> = (1..=13)
        .map(|i| BackfilledDay {
            date: if i <= 10 {
                format!("2026-06-{}", 20 + i)
            } else {
                format!("2026-07-{:02}", i - 10)
            },
            water: true,
            outdoor_workout: true,
            second_workout: true,
            reading: true,
            diet: true,
            no_junk: true,
            photo: true,
            extra_ids: vec![],
        })
        .collect();
    a.store
        .backfill_days(days, at("2026-07-04", 9, 5))
        .expect("backfill");
    // A full live day 14 (incl. the job extra).
    log_mixed_day(&a.store);
    sync(&srv.app, &alice, &a.store).await;

    let (status, body) = json_request(
        &srv.app,
        "GET",
        &format!("/v1/groups/{gid}"),
        Some(&alice),
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let dto = body["members"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["is_self"] == json!(true))
        .expect("alice dto");
    assert_eq!(dto["day_index"], json!(14));
    assert_eq!(
        dto["current_run"],
        json!(14),
        "13 backfilled + full live day 14"
    );
    for t in [
        "water",
        "outdoor_workout",
        "second_workout",
        "reading",
        "diet",
        "no_junk",
        "photo",
    ] {
        assert_eq!(
            dto["tasks"][t],
            json!(true),
            "task {t} true on a complete day"
        );
    }
    assert_eq!(dto["weekly_extra_done"], json!(true));
}

/// Regression: DELETE /v1/account for the CREATOR of a group that still has
/// other members must succeed (it used to 500 on the `created_by_account`
/// foreign key and leave the account half-deleted). The group survives, its
/// creator is reassigned to a remaining member, and the whole delete is atomic.
#[tokio::test]
async fn delete_account_succeeds_for_group_creator() {
    let srv = test_server(true);
    let (alice, _aid) = auth_account(&srv.app, "sub-alice").await;
    let (bob, _bid) = auth_account(&srv.app, "sub-bob").await;

    // Alice creates the group (so groups.created_by_account = Alice); Bob joins.
    let (gid, code) = create_group(&srv.app, &alice, "Crew", "Alice").await;
    let (status, _b) = json_request(
        &srv.app,
        "POST",
        "/v1/groups/join",
        Some(&bob),
        json!({ "invite_code": code, "display_name": "Bob" }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // The creator deletes her account while Bob remains -> the group must
    // survive and the delete must not fail on the dangling creator FK.
    let (status, _b) =
        json_request(&srv.app, "DELETE", "/v1/account", Some(&alice), Value::Null).await;
    assert_eq!(
        status,
        StatusCode::NO_CONTENT,
        "creator delete with remaining members must succeed"
    );

    {
        let conn = srv.state.db.lock().unwrap();
        // Fully deleted, not stripped-but-surviving.
        let alice_rows: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM account WHERE apple_sub = 'sub-alice'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(alice_rows, 0, "the creator's account is fully deleted");
        // The surviving group's creator was reassigned to a LIVE member.
        let created_by: i64 = conn
            .query_row(
                "SELECT created_by_account FROM groups WHERE id = ?1",
                [&gid],
                |r| r.get(0),
            )
            .unwrap();
        let account_exists: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM account WHERE id = ?1",
                [created_by],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(
            account_exists, 1,
            "created_by_account must reference a live account (no dangling FK)"
        );
    }

    // Bob still sees the group he remains in.
    let (status, body) = json_request(
        &srv.app,
        "GET",
        &format!("/v1/groups/{gid}"),
        Some(&bob),
        Value::Null,
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "surviving group still readable: {body}"
    );
    assert_eq!(
        body["members"].as_array().unwrap().len(),
        1,
        "only Bob remains"
    );

    // Sole-creator case: Bob (now alone) deletes -> the group is removed too and
    // the delete still succeeds.
    let (status, _b) =
        json_request(&srv.app, "DELETE", "/v1/account", Some(&bob), Value::Null).await;
    assert_eq!(
        status,
        StatusCode::NO_CONTENT,
        "sole-member creator delete succeeds"
    );
    let conn = srv.state.db.lock().unwrap();
    let group_rows: i64 = conn
        .query_row("SELECT COUNT(*) FROM groups WHERE id = ?1", [&gid], |r| {
            r.get(0)
        })
        .unwrap();
    assert_eq!(group_rows, 0, "last member's delete removes the group");
}

/// Regression: a malformed challenge config (e.g. an unparseable start_date)
/// must be rejected on ingest with a 400 and roll back the push so the device
/// can retry the same events.
#[tokio::test]
async fn sync_rejects_malformed_challenge_config() {
    let srv = test_server(true);
    let (token, _aid) = auth_account(&srv.app, "sub-badcfg").await;

    let c = new_client();
    c.store
        .create_challenge(challenge_cfg("2026-06-21", at("2026-07-04", 9, 0)))
        .expect("create");
    sync(&srv.app, &token, &c.store).await;
    let pushed = c
        .store
        .log_water(500, at("2026-07-04", 10, 0), None)
        .unwrap();
    let valid_body = sync_request_body(&c.store.prepare_sync(CTX.into(), 10).unwrap());
    let mut invalid_body = valid_body.clone();
    invalid_body["config"]["challenge"]["challenge"]["start_date"] = json!("NOT-A-REAL-DATE");

    let (status, _b) = json_request(&srv.app, "POST", "/v1/sync", Some(&token), invalid_body).await;
    assert_eq!(
        status,
        StatusCode::BAD_REQUEST,
        "a malformed challenge config must be rejected on ingest"
    );

    let observer = new_client();
    let after_failure = sync(&srv.app, &token, &observer.store).await;
    assert_eq!(after_failure["events"], json!([]));
    assert_eq!(after_failure["new_last_server_seq"], 0);

    let (status, retry) =
        json_request(&srv.app, "POST", "/v1/sync", Some(&token), valid_body).await;
    assert_eq!(status, StatusCode::OK, "valid retry failed: {retry}");
    assert_eq!(retry["acked_uuids"], json!([pushed.event_uuid]));
    assert_eq!(retry["new_last_server_seq"], 1);

    let after_retry = sync(&srv.app, &token, &observer.store).await;
    let pulled: Vec<WireEvent> = serde_json::from_value(after_retry["events"].clone()).unwrap();
    assert_eq!(pulled.len(), 1);
    assert_eq!(pulled[0].uuid, pushed.event_uuid);
    assert_eq!(after_retry["new_last_server_seq"], 1);
}

/// Regression: even if a bad challenge config is somehow already stored for ONE
/// member (bypassing ingest validation), GET /v1/groups/:id must not 500 for
/// the whole group — that member degrades to inactive and everyone else stays
/// visible.
#[tokio::test]
async fn one_members_bad_config_does_not_fault_the_group() {
    let now = at("2026-07-04", 22, 0);
    let srv = test_server_with_clock(true, now.epoch_secs);
    let (alice, _aid) = auth_account(&srv.app, "sub-alice").await;
    let (bob, bob_id) = auth_account(&srv.app, "sub-bob").await;

    let (gid, code) = create_group(&srv.app, &alice, "Crew", "Alice").await;
    let (status, _b) = json_request(
        &srv.app,
        "POST",
        "/v1/groups/join",
        Some(&bob),
        json!({ "invite_code": code, "display_name": "Bob" }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let a = new_client();
    a.store
        .create_challenge(challenge_cfg("2026-06-21", at("2026-07-04", 9, 0)))
        .expect("a create");
    log_mixed_day(&a.store);
    sync(&srv.app, &alice, &a.store).await;

    let b = new_client();
    b.store
        .create_challenge(challenge_cfg("2026-06-21", at("2026-07-04", 9, 0)))
        .expect("b create");
    b.store
        .log_water(500, at("2026-07-04", 8, 0), None)
        .expect("b water");
    sync(&srv.app, &bob, &b.store).await;

    // Corrupt Bob's STORED challenge config directly (bypassing ingest
    // validation, mirroring anything a prior build could have persisted).
    {
        let conn = srv.state.db.lock().unwrap();
        let payload: String = conn
            .query_row(
                &format!(
                    "SELECT payload FROM config_slot WHERE account_id = {bob_id} AND slot = 'challenge'"
                ),
                [],
                |r| r.get(0),
            )
            .unwrap();
        let mut v: Value = serde_json::from_str(&payload).unwrap();
        v["challenge"]["start_date"] = json!("NOT-A-REAL-DATE");
        conn.execute(
            &format!(
                "UPDATE config_slot SET payload = ?1 WHERE account_id = {bob_id} AND slot = 'challenge'"
            ),
            [v.to_string()],
        )
        .unwrap();
    }

    let (status, body) = json_request(
        &srv.app,
        "GET",
        &format!("/v1/groups/{gid}"),
        Some(&alice),
        Value::Null,
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "one member's bad config must not fault the whole group: {body}"
    );
    let members = body["members"].as_array().unwrap();
    assert_eq!(members.len(), 2);
    let bob_dto = members
        .iter()
        .find(|m| m["display_name"] == json!("Bob"))
        .expect("bob dto");
    assert_eq!(
        bob_dto["is_active"],
        json!(false),
        "the bad-config member degrades to inactive"
    );
    assert!(
        bob_dto.get("day_index").is_none(),
        "a degraded member exposes no day fields"
    );
    let alice_dto = members
        .iter()
        .find(|m| m["is_self"] == json!(true))
        .expect("alice dto");
    assert_eq!(
        alice_dto["is_active"],
        json!(true),
        "the honest member is unaffected"
    );
}

/// Privacy regression: the same person co-present in two groups must carry a
/// DIFFERENT opaque handle in each (so they can't be correlated), and the
/// global account id must never appear on the group wire.
#[tokio::test]
async fn member_handle_differs_across_groups_and_hides_account_id() {
    let now = at("2026-07-04", 22, 0);
    let srv = test_server_with_clock(true, now.epoch_secs);
    let (alice, _aid) = auth_account(&srv.app, "sub-alice").await;
    let (bob, _bid) = auth_account(&srv.app, "sub-bob").await;

    let (g1, c1) = create_group(&srv.app, &alice, "One", "Alice").await;
    let (g2, c2) = create_group(&srv.app, &alice, "Two", "Alice").await;
    for (code, name) in [(&c1, "BobOne"), (&c2, "BobTwo")] {
        let (status, _b) = json_request(
            &srv.app,
            "POST",
            "/v1/groups/join",
            Some(&bob),
            json!({ "invite_code": code, "display_name": name }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
    }

    fn bob_handle(body: &Value) -> String {
        body["members"]
            .as_array()
            .unwrap()
            .iter()
            .find(|m| {
                m["display_name"]
                    .as_str()
                    .is_some_and(|n| n.starts_with("Bob"))
            })
            .and_then(|m| m["member_handle"].as_str())
            .expect("bob's handle")
            .to_owned()
    }

    let (_s, b1) = json_request(
        &srv.app,
        "GET",
        &format!("/v1/groups/{g1}"),
        Some(&alice),
        Value::Null,
    )
    .await;
    let (_s, b2) = json_request(
        &srv.app,
        "GET",
        &format!("/v1/groups/{g2}"),
        Some(&alice),
        Value::Null,
    )
    .await;

    assert_ne!(
        bob_handle(&b1),
        bob_handle(&b2),
        "the same user must NOT share a handle across groups (correlation defeat)"
    );
    assert!(
        !b1.to_string().contains("account_id") && !b2.to_string().contains("account_id"),
        "the global account id must never appear on the group wire"
    );
}

// --- email OTP sign-in -----------------------------------------------------

fn fixed_clock(secs: i64) -> Clock {
    Arc::new(move || secs)
}

fn adjustable_clock(start: i64) -> (Clock, Arc<AtomicI64>) {
    let seconds = Arc::new(AtomicI64::new(start));
    let clock_seconds = seconds.clone();
    let clock: Clock = Arc::new(move || clock_seconds.load(Ordering::SeqCst));
    (clock, seconds)
}

async fn request_email_code(app: &axum::Router, email: &str) -> (StatusCode, Value) {
    json_request(
        app,
        "POST",
        "/v1/auth/email/request",
        None,
        json!({"email": email}),
    )
    .await
}

async fn verify_email_code(app: &axum::Router, email: &str, code: &str) -> (StatusCode, Value) {
    json_request(
        app,
        "POST",
        "/v1/auth/email/verify",
        None,
        json!({"email": email, "code": code}),
    )
    .await
}

fn mistyped_code(code: &str) -> &str {
    if code == "000000" {
        "111111"
    } else {
        "000000"
    }
}

#[tokio::test]
async fn email_otp_resend_wait_survives_exhaustion_and_redemption() {
    let recorder = Arc::new(RecordingSender::default());
    let (clock, secs) = adjustable_clock(1_700_000_000);
    let srv = test_server_email(true, clock, recorder.clone());
    let app = &srv.app;
    let exhausted = "exhausted@example.test";
    let redeemed = "redeemed@example.test";

    assert_eq!(
        request_email_code(app, exhausted).await.0,
        StatusCode::NO_CONTENT
    );
    let code = recorder.code_for(exhausted).unwrap();
    for _ in 0..5 {
        assert_eq!(
            verify_email_code(app, exhausted, mistyped_code(&code))
                .await
                .0,
            StatusCode::UNAUTHORIZED
        );
    }
    assert_eq!(
        request_email_code(app, redeemed).await.0,
        StatusCode::NO_CONTENT
    );
    let code = recorder.code_for(redeemed).unwrap();
    assert_eq!(
        verify_email_code(app, redeemed, &code).await.0,
        StatusCode::OK
    );

    secs.fetch_add(29, Ordering::SeqCst);
    for email in [exhausted, redeemed] {
        assert_eq!(
            request_email_code(app, email).await.0,
            StatusCode::NO_CONTENT
        );
        assert_eq!(recorder.delivery_count(email), 1, "resend wait for {email}");
    }

    secs.fetch_add(1, Ordering::SeqCst);
    for email in [exhausted, redeemed] {
        assert_eq!(
            request_email_code(app, email).await.0,
            StatusCode::NO_CONTENT
        );
        assert_eq!(
            recorder.delivery_count(email),
            2,
            "resend at 30 seconds for {email}"
        );
    }
}

#[tokio::test]
async fn email_otp_redemption_keeps_the_resend_wait_for_an_existing_code() {
    let recorder = Arc::new(RecordingSender::default());
    let now = common::now_epoch();
    let dir = tempfile::tempdir().expect("tempdir");
    let email = "existing-code@example.test";
    let code = "123456";
    // A pending OTP issued by a server that did not yet store separate limits.
    let old_db = rusqlite::Connection::open(dir.path().join("server.sqlite")).unwrap();
    old_db
        .execute_batch(
            "CREATE TABLE email_code (
             email TEXT PRIMARY KEY,
             code_hash TEXT NOT NULL,
             expires_at_epoch INTEGER NOT NULL,
             attempts INTEGER NOT NULL DEFAULT 0,
             created_at_epoch INTEGER NOT NULL
         );",
        )
        .unwrap();
    old_db
        .execute(
            "INSERT INTO email_code (email, code_hash, expires_at_epoch, created_at_epoch)
             VALUES (?1, ?2, ?3, ?4)",
            rusqlite::params![email, drome_server::auth::hash_token(code), now + 600, now],
        )
        .unwrap();
    drop(old_db);
    let srv = test_server_email_in_dir(true, fixed_clock(now), recorder.clone(), dir);

    assert_eq!(
        verify_email_code(&srv.app, email, code).await.0,
        StatusCode::OK
    );
    assert_eq!(
        request_email_code(&srv.app, email).await.0,
        StatusCode::NO_CONTENT
    );
    assert_eq!(recorder.delivery_count(email), 0);
}

#[tokio::test]
async fn email_otp_starts_a_fresh_window_after_expired_limits_are_pruned() {
    let start = 1_700_000_000;
    let (clock, now) = adjustable_clock(start);
    let sender = Arc::new(RecordingSender::default());
    let srv = test_server_email(true, clock, sender.clone());
    let email = "returning-to-inbox@example.test";
    let app = &srv.app;

    assert_eq!(
        request_email_code(app, email).await.0,
        StatusCode::NO_CONTENT
    );
    let first = sender.code_for(email).unwrap();
    assert_eq!(
        verify_email_code(app, email, mistyped_code(&first)).await.0,
        StatusCode::UNAUTHORIZED
    );
    now.store(start + 800, Ordering::SeqCst);
    assert_eq!(
        request_email_code(app, email).await.0,
        StatusCode::NO_CONTENT
    );
    let current = sender.code_for(email).unwrap();
    assert_eq!(
        verify_email_code(app, email, mistyped_code(&current))
            .await
            .0,
        StatusCode::UNAUTHORIZED
    );

    now.store(start + 901, Ordering::SeqCst);
    assert_eq!(
        request_email_code(app, "unrelated@example.test").await.0,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        verify_email_code(app, email, mistyped_code(&current))
            .await
            .0,
        StatusCode::UNAUTHORIZED
    );
    let window: (i64, i64) = srv
        .state
        .db
        .lock()
        .unwrap()
        .query_row(
            "SELECT window_ends_at_epoch, failed_attempts FROM email_code_limit WHERE email = ?1",
            [email],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(window, (start + 901 + 900, 1));
}

#[tokio::test]
async fn email_otp_attempt_budget_spans_codes_and_recovers() {
    let recorder = Arc::new(RecordingSender::default());
    let start = 1_700_000_000;
    let (clock, secs) = adjustable_clock(start);
    let srv = test_server_email(true, clock, recorder.clone());
    let app = &srv.app;
    let email = "mistypes@example.test";

    assert_eq!(
        request_email_code(app, email).await.0,
        StatusCode::NO_CONTENT
    );
    let first = recorder.code_for(email).unwrap();
    for _ in 0..5 {
        assert_eq!(
            verify_email_code(app, email, mistyped_code(&first)).await.0,
            StatusCode::UNAUTHORIZED
        );
    }
    secs.fetch_add(30, Ordering::SeqCst);
    assert_eq!(
        request_email_code(app, " Mistypes@Example.Test ").await.0,
        StatusCode::NO_CONTENT
    );
    let second = recorder.code_for(email).unwrap();
    assert_eq!(recorder.delivery_count(email), 2);
    for _ in 0..2 {
        assert_eq!(
            verify_email_code(app, email, mistyped_code(&second))
                .await
                .0,
            StatusCode::UNAUTHORIZED
        );
    }
    let owner = authenticate(app, "budget-owner").await;
    let (status, body) = json_request(
        app,
        "POST",
        "/v1/account/link/code",
        Some(&owner),
        json!({}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let link_code = body["link_code"].as_str().unwrap();
    let (status, _) = json_request(
        app,
        "POST",
        "/v1/account/link",
        None,
        json!({"link_code": link_code, "email": email, "code": mistyped_code(&second)}),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (blocked, _) = verify_email_code(app, email, &second).await;
    assert_eq!(blocked, StatusCode::TOO_MANY_REQUESTS);
    let (blocked, _) = json_request(
        app,
        "POST",
        "/v1/account/link",
        None,
        json!({"link_code": link_code, "email": email, "code": second}),
    )
    .await;
    assert_eq!(blocked, StatusCode::TOO_MANY_REQUESTS);

    secs.store(start + 14 * 60, Ordering::SeqCst);
    assert_eq!(
        request_email_code(app, email).await.0,
        StatusCode::NO_CONTENT
    );
    assert_eq!(recorder.delivery_count(email), 2);
    let other = "other@example.test";
    assert_eq!(
        request_email_code(app, other).await.0,
        StatusCode::NO_CONTENT
    );
    let other_code = recorder.code_for(other).unwrap();
    assert_eq!(
        verify_email_code(app, other, &other_code).await.0,
        StatusCode::OK
    );

    secs.store(start + 15 * 60, Ordering::SeqCst);
    assert_eq!(
        request_email_code(app, email).await.0,
        StatusCode::NO_CONTENT
    );
    assert_eq!(recorder.delivery_count(email), 3);
    let third = recorder.code_for(email).unwrap();
    for _ in 0..2 {
        assert_eq!(
            verify_email_code(app, email, mistyped_code(&third)).await.0,
            StatusCode::UNAUTHORIZED
        );
    }
    assert_eq!(
        verify_email_code(app, email, &third).await.0,
        StatusCode::OK
    );
}

#[tokio::test]
async fn email_otp_responses_match_for_new_and_returning_addresses() {
    let recorder = Arc::new(RecordingSender::default());
    let (clock, secs) = adjustable_clock(1_700_000_000);
    let srv = test_server_email(true, clock, recorder.clone());
    let app = &srv.app;
    let returning = "returning@example.test";
    let new = "new@example.test";
    sign_in_email(app, &recorder, returning).await;
    secs.fetch_add(30, Ordering::SeqCst);

    let returned = request_email_code(app, returning).await;
    assert_eq!(returned.0, StatusCode::NO_CONTENT);
    assert_eq!(returned, request_email_code(app, new).await);
    let returning_mistype = recorder.code_for(returning).unwrap();
    let new_mistype = recorder.code_for(new).unwrap();
    let returned = verify_email_code(app, returning, mistyped_code(&returning_mistype)).await;
    assert_eq!(returned.0, StatusCode::UNAUTHORIZED);
    assert_eq!(
        returned,
        verify_email_code(app, new, mistyped_code(&new_mistype)).await
    );
}

#[tokio::test]
async fn email_otp_request_then_verify_mints_a_working_session() {
    let recorder = Arc::new(RecordingSender::default());
    let srv = test_server_email(true, fixed_clock(1_700_000_000), recorder.clone());

    // Request a code — mixed case + surrounding space normalizes away.
    let (status, _) = json_request(
        &srv.app,
        "POST",
        "/v1/auth/email/request",
        None,
        json!({ "email": " Sam@Example.COM " }),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);

    // The sender captured a six-digit code, keyed by the normalized address.
    let code = recorder
        .code_for("sam@example.com")
        .expect("a code was sent");
    assert_eq!(code.len(), 6);
    assert!(code.chars().all(|c| c.is_ascii_digit()));

    // Verify it → a session.
    let (status, body) = json_request(
        &srv.app,
        "POST",
        "/v1/auth/email/verify",
        None,
        json!({ "email": "sam@example.com", "code": code }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let access = body["access_token"]
        .as_str()
        .expect("access token")
        .to_owned();
    assert!(!access.is_empty());

    // The session authenticates a real (authed) route.
    let (status, _) =
        json_request(&srv.app, "GET", "/v1/entitlement", Some(&access), json!({})).await;
    assert_eq!(status, StatusCode::OK);

    // The code is single-use: replaying it now fails.
    let (status, _) = json_request(
        &srv.app,
        "POST",
        "/v1/auth/email/verify",
        None,
        json!({ "email": "sam@example.com", "code": code }),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn account_link_attaches_email_without_creating_a_second_account() {
    let recorder = Arc::new(RecordingSender::default());
    let (clock, secs) = adjustable_clock(1_700_000_000);
    let srv = test_server_email(true, clock, recorder.clone());

    json_request(
        &srv.app,
        "POST",
        "/v1/auth/email/request",
        None,
        json!({ "email": "owner@example.com" }),
    )
    .await;
    let owner_code = recorder.code_for("owner@example.com").expect("owner code");
    let (status, owner) = json_request(
        &srv.app,
        "POST",
        "/v1/auth/email/verify",
        None,
        json!({ "email": "owner@example.com", "code": owner_code }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let owner_id = owner["account_id"].as_i64().expect("account id");
    let access = owner["access_token"].as_str().expect("access");

    let (status, link) = json_request(
        &srv.app,
        "POST",
        "/v1/account/link/code",
        Some(access),
        json!({}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let link_code = link["link_code"].as_str().expect("link code");

    json_request(
        &srv.app,
        "POST",
        "/v1/auth/email/request",
        None,
        json!({ "email": "android@example.com" }),
    )
    .await;
    let android_code = recorder
        .code_for("android@example.com")
        .expect("android code");
    let (status, linked) = json_request(
        &srv.app,
        "POST",
        "/v1/account/link",
        None,
        json!({ "link_code": link_code, "email": "android@example.com", "code": android_code }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(linked["account_id"], json!(owner_id));

    // The attached identity signs into the original account thereafter.
    secs.fetch_add(30, Ordering::SeqCst);
    json_request(
        &srv.app,
        "POST",
        "/v1/auth/email/request",
        None,
        json!({ "email": "android@example.com" }),
    )
    .await;
    let again = recorder
        .code_for("android@example.com")
        .expect("fresh code");
    let (_, session) = json_request(
        &srv.app,
        "POST",
        "/v1/auth/email/verify",
        None,
        json!({ "email": "android@example.com", "code": again }),
    )
    .await;
    assert_eq!(session["account_id"], json!(owner_id));

    let count: i64 = srv
        .state
        .db
        .lock()
        .unwrap()
        .query_row("SELECT COUNT(*) FROM account", [], |row| row.get(0))
        .unwrap();
    assert_eq!(
        count, 1,
        "attach-first must never mint a provisional account"
    );
}

/// A link code follows the bearer that authenticated this request. Another
/// session on the same account, created inside the ten-minute window, must
/// not authorize an older bearer.
#[tokio::test]
async fn link_code_requires_the_authenticating_session_be_recent() {
    use std::sync::atomic::{AtomicI64, Ordering};

    let recorder = Arc::new(RecordingSender::default());
    let secs = Arc::new(AtomicI64::new(1_700_000_000));
    let secs_read = secs.clone();
    let clock: Clock = Arc::new(move || secs_read.load(Ordering::SeqCst));
    let srv = test_server_email(true, clock, recorder);

    let (older_access, older_account_id) = auth_account(&srv.app, "link-window-user").await;

    // Eleven minutes later the first session is outside the ten-minute window.
    secs.store(1_700_000_000 + 11 * 60, Ordering::SeqCst);

    let (newer_access, newer_account_id) = auth_account(&srv.app, "link-window-user").await;
    assert_eq!(older_account_id, newer_account_id);

    let (status, denied) = json_request(
        &srv.app,
        "POST",
        "/v1/account/link/code",
        Some(&older_access),
        json!({}),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(denied["error"], json!("recent_auth_required"));

    let (status, issued) = json_request(
        &srv.app,
        "POST",
        "/v1/account/link/code",
        Some(&newer_access),
        json!({}),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "recent session was refused: {issued}"
    );
    assert!(
        issued["link_code"]
            .as_str()
            .is_some_and(|code| !code.is_empty()),
        "a session created inside the window still receives a link code"
    );
}

#[tokio::test]
async fn email_otp_wrong_code_burns_attempts_then_invalidates() {
    let recorder = Arc::new(RecordingSender::default());
    let srv = test_server_email(true, fixed_clock(1_700_000_000), recorder.clone());
    json_request(
        &srv.app,
        "POST",
        "/v1/auth/email/request",
        None,
        json!({ "email": "a@b.com" }),
    )
    .await;
    let good = recorder.code_for("a@b.com").expect("code");
    let wrong = if good == "000000" { "111111" } else { "000000" };

    // Five wrong guesses, each 401. The fifth also invalidates the code.
    for _ in 0..5 {
        let (status, _) = json_request(
            &srv.app,
            "POST",
            "/v1/auth/email/verify",
            None,
            json!({ "email": "a@b.com", "code": wrong }),
        )
        .await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
    }
    // Even the correct code no longer works — the row was burned.
    let (status, _) = json_request(
        &srv.app,
        "POST",
        "/v1/auth/email/verify",
        None,
        json!({ "email": "a@b.com", "code": good }),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn email_otp_expired_code_is_rejected() {
    use std::sync::atomic::{AtomicI64, Ordering};
    let recorder = Arc::new(RecordingSender::default());
    let secs = Arc::new(AtomicI64::new(1_700_000_000));
    let secs_read = secs.clone();
    let clock: Clock = Arc::new(move || secs_read.load(Ordering::SeqCst));
    let srv = test_server_email(true, clock, recorder.clone());

    json_request(
        &srv.app,
        "POST",
        "/v1/auth/email/request",
        None,
        json!({ "email": "c@d.com" }),
    )
    .await;
    let code = recorder.code_for("c@d.com").expect("code");

    // Advance past the 10-minute TTL; the code is now expired.
    secs.fetch_add(10 * 60 + 1, Ordering::SeqCst);
    let (status, _) = json_request(
        &srv.app,
        "POST",
        "/v1/auth/email/verify",
        None,
        json!({ "email": "c@d.com", "code": code }),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn email_otp_rejects_malformed_address() {
    let recorder = Arc::new(RecordingSender::default());
    let srv = test_server_email(true, fixed_clock(1_700_000_000), recorder.clone());
    for bad in ["not-an-email", "a@b", "a@@b.com", "a b@c.com", "@x.com"] {
        let (status, _) = json_request(
            &srv.app,
            "POST",
            "/v1/auth/email/request",
            None,
            json!({ "email": bad }),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "bad address {bad:?}");
    }
    assert!(recorder.code_for("not-an-email").is_none());
}

/// Drives the email-OTP request+verify flow to a minted session, so a test can
/// then inspect the recorder for the operator signup notification.
async fn sign_in_email(app: &axum::Router, recorder: &RecordingSender, email: &str) {
    let deliveries = recorder.delivery_count(email);
    assert_eq!(
        request_email_code(app, email).await.0,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        recorder.delivery_count(email),
        deliveries + 1,
        "request should deliver a fresh code for {email}"
    );
    let code = recorder.code_for(email).expect("code recorded");
    let (status, _) = verify_email_code(app, email, &code).await;
    assert_eq!(
        status,
        StatusCode::OK,
        "verify should mint a session for {email}"
    );
}

// docs/specs.md "Accounts": the operator is emailed on every new account, but
// NOT on a returning sign-in.
#[tokio::test]
async fn signup_notification_fires_once_per_new_account() {
    let recorder = Arc::new(RecordingSender::default());
    let (clock, secs) = adjustable_clock(1_700_000_000);
    let srv = test_server_email(true, clock, recorder.clone());

    // First sign-in for this address creates the account → one notification,
    // carrying the new account's email to the configured operator.
    sign_in_email(&srv.app, &recorder, "new@user.com").await;
    assert_eq!(
        recorder.signups(),
        vec![("ops@drome.test".to_owned(), Some("new@user.com".to_owned()))],
    );

    // Once the resend wait ends, a returning sign-in sends no notification.
    secs.fetch_add(30, Ordering::SeqCst);
    sign_in_email(&srv.app, &recorder, "new@user.com").await;
    assert_eq!(recorder.signups().len(), 1, "re-auth must not notify again");

    // A different address is a distinct new account → a second notification.
    sign_in_email(&srv.app, &recorder, "other@user.com").await;
    assert_eq!(recorder.signups().len(), 2);
    assert_eq!(recorder.signups()[1].1.as_deref(), Some("other@user.com"));
}
