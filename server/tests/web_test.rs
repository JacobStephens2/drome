//! Drome in the browser, server side (docs/WEB.md "Server additions"): guest
//! accounts, invites, seasons, the group pass, counts and the stats report.
//! Stripe is a recorder here; nothing in this file can reach the network.

mod common;

use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex};

use axum::body::Body;
use axum::http::{header, HeaderMap, Request, StatusCode};
use axum::Router;
use common::{
    at, challenge_cfg, full_response, json_request, json_request_from_peer, new_client, sync,
    test_server, test_server_email, valid_token, RecordingSender, TestServer,
};
use drome_server::error::ApiError;
use drome_server::group_pass::{CheckoutProvider, CheckoutRequest, CheckoutSession, GroupPass};
use drome_server::{build_router, db, groups, stats, AppState, Clock};
use hmac::{Hmac, Mac};
use serde_json::{json, Value};
use sha2::Sha256;

const NOW: i64 = 1_800_000_000; // 2027-01-15
const KEY_A: &str = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const KEY_B: &str = "B-_xyz0123456789BBBBBBBBBBBBBBBBBBBBBBBBBBB";
const WEBHOOK_SECRET: &str = "test-signing-secret";

// --- helpers ---------------------------------------------------------------

async fn post(app: &Router, uri: &str, token: Option<&str>, body: Value) -> (StatusCode, Value) {
    json_request(app, "POST", uri, token, body).await
}

async fn get(app: &Router, uri: &str, token: Option<&str>) -> (StatusCode, Value) {
    json_request(app, "GET", uri, token, Value::Null).await
}

/// A JSON POST with an optional Cookie header, returning the response headers.
async fn post_cookie(
    app: &Router,
    uri: &str,
    cookie: Option<&str>,
    body: Value,
) -> (StatusCode, HeaderMap, Value) {
    let mut request = Request::builder()
        .method("POST")
        .uri(uri)
        .header("content-type", "application/json");
    if let Some(cookie) = cookie {
        request = request.header("cookie", cookie);
    }
    let request = request.body(Body::from(body.to_string())).unwrap();
    full_response(app, request).await
}

fn set_cookie(headers: &HeaderMap) -> &str {
    headers
        .get(header::SET_COOKIE)
        .expect("a Set-Cookie header")
        .to_str()
        .unwrap()
}

/// Signs in the numbered guest and returns its bearer token.
async fn guest(app: &Router, n: usize) -> String {
    let (status, body) = post(
        app,
        "/v1/auth/guest",
        None,
        json!({ "guest_key": format!("{n:0>43}") }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "guest failed: {body}");
    body["access_token"].as_str().unwrap().to_owned()
}

async fn create_group(app: &Router, token: &str) -> (String, String) {
    let (status, body) = post(
        app,
        "/v1/groups",
        Some(token),
        json!({ "name": "Oasis", "display_name": "Org", "can_wait": true }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "create failed: {body}");
    (
        body["id"].as_str().unwrap().to_owned(),
        body["invite_code"].as_str().unwrap().to_owned(),
    )
}

async fn join(app: &Router, token: &str, code: &str, name: &str) -> Value {
    let (status, body) = post(
        app,
        "/v1/groups/join",
        Some(token),
        json!({ "invite_code": code, "display_name": name, "can_wait": true }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "nobody is refused: {body}");
    body
}

/// What the invite page asks for.
async fn open_invite(app: &Router, code: &str) -> (StatusCode, Value) {
    post(app, "/v1/invites", None, json!({ "code": code })).await
}

async fn member_names(app: &Router, token: &str, group: &str) -> Vec<String> {
    let (status, body) = get(app, &format!("/v1/groups/{group}"), Some(token)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    body["members"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m| m["display_name"].as_str().unwrap().to_owned())
        .collect()
}

fn scalar(srv: &TestServer, sql: &str) -> i64 {
    let conn = srv.state.db.lock().unwrap();
    conn.query_row(sql, [], |r| r.get(0)).unwrap()
}

fn counted(srv: &TestServer, event: &str) -> i64 {
    scalar(
        srv,
        &format!("SELECT COALESCE(SUM(n), 0) FROM daily_count WHERE event = '{event}'"),
    )
}

/// Opens numbered pages and remembers what it was asked for.
#[derive(Default)]
struct FakeCheckout {
    requests: Mutex<Vec<CheckoutRequest>>,
    fail: bool,
}

impl CheckoutProvider for FakeCheckout {
    fn create(&self, req: &CheckoutRequest) -> Result<CheckoutSession, ApiError> {
        if self.fail {
            return Err(ApiError::bad_gateway("no"));
        }
        let mut requests = self.requests.lock().unwrap();
        requests.push(req.clone());
        let id = format!("cs_test_{}", requests.len());
        Ok(CheckoutSession {
            url: format!("https://checkout.example/{id}"),
            id,
        })
    }
}

struct PassServer {
    srv: TestServer,
    app: Router,
    stripe: Arc<FakeCheckout>,
    clock: Arc<AtomicI64>,
}

impl PassServer {
    fn new() -> Self {
        Self::with_provider(FakeCheckout::default())
    }

    fn with_provider(provider: FakeCheckout) -> Self {
        let clock = Arc::new(AtomicI64::new(NOW));
        let srv = test_server_email(true, reads(&clock), Arc::new(RecordingSender::default()));
        let stripe = Arc::new(provider);
        let app = build_router(srv.state.clone().with_group_pass(pass(&stripe, 1_900)));
        Self {
            srv,
            app,
            stripe,
            clock,
        }
    }

    /// Delivers a webhook event signed the way Stripe signs.
    async fn deliver(&self, event: &Value) -> (StatusCode, Value) {
        let body = event.to_string();
        let now = self.clock.load(Ordering::SeqCst);
        let signature = format!("t={now},v1={}", sign(&body, now));
        deliver_raw(&self.app, &signature, body).await
    }

    /// The organizer opens checkout; returns the session id.
    async fn open_checkout(&self, token: &str, group: &str) -> String {
        let (status, body) = post(
            &self.app,
            &format!("/v1/groups/{group}/pass/checkout"),
            Some(token),
            Value::Null,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "checkout failed: {body}");
        let url = body["url"].as_str().unwrap();
        url.rsplit('/').next().unwrap().to_owned()
    }
}

/// A server clock the test can move.
fn reads(clock: &Arc<AtomicI64>) -> Clock {
    let clock = clock.clone();
    Arc::new(move || clock.load(Ordering::SeqCst))
}

fn pass(stripe: &Arc<FakeCheckout>, price_cents: i64) -> GroupPass {
    GroupPass::new(
        Some(stripe.clone()),
        Some(WEBHOOK_SECRET.to_owned()),
        price_cents,
    )
}

fn sign(body: &str, t: i64) -> String {
    let mut mac = Hmac::<Sha256>::new_from_slice(WEBHOOK_SECRET.as_bytes()).unwrap();
    mac.update(format!("{t}.{body}").as_bytes());
    mac.finalize()
        .into_bytes()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

async fn deliver_raw(app: &Router, signature: &str, body: String) -> (StatusCode, Value) {
    let request = Request::builder()
        .method("POST")
        .uri("/v1/stripe/webhook")
        .header("content-type", "application/json")
        .header("stripe-signature", signature)
        .body(Body::from(body))
        .unwrap();
    let (status, _, body) = full_response(app, request).await;
    (status, body)
}

fn paid_event(event_id: &str, session_id: &str, group: &str) -> Value {
    json!({
        "id": event_id,
        "type": "checkout.session.completed",
        "data": { "object": {
            "id": session_id,
            "object": "checkout.session",
            "mode": "payment",
            "payment_status": "paid",
            "amount_total": 1900,
            "currency": "usd",
            "client_reference_id": group,
            "payment_intent": "pi_test_1",
            "metadata": { "product": "drome_group_pass", "group_id": group },
        } },
    })
}

// --- guests ----------------------------------------------------------------

#[tokio::test]
async fn a_guest_key_opens_the_same_account_every_time() {
    let srv = test_server(true);
    let (status, headers, first) = post_cookie(
        &srv.app,
        "/v1/auth/guest",
        None,
        json!({ "guest_key": KEY_A }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        set_cookie(&headers),
        format!(
            "drome_guest={KEY_A}; HttpOnly; Secure; SameSite=Strict; Path=/v1/auth/guest; \
             Max-Age=34560000"
        )
    );
    assert_eq!(headers[header::CACHE_CONTROL], "no-store");
    for field in ["access_token", "refresh_token"] {
        assert!(first[field].as_str().is_some(), "{field}");
    }
    assert!(first["expires_at_epoch"].as_i64().is_some());

    let (_, again) = post(
        &srv.app,
        "/v1/auth/guest",
        None,
        json!({ "guest_key": KEY_A }),
    )
    .await;
    let (_, other) = post(
        &srv.app,
        "/v1/auth/guest",
        None,
        json!({ "guest_key": KEY_B }),
    )
    .await;
    assert_eq!(first["account_id"], again["account_id"]);
    assert_ne!(first["account_id"], other["account_id"]);

    // A guest's session is a session like any other, and the key itself is
    // nowhere in the database.
    let token = again["access_token"].as_str().unwrap();
    let store = new_client();
    store
        .store
        .create_challenge(challenge_cfg("2026-06-21", at("2026-07-04", 9, 0)))
        .unwrap();
    sync(&srv.app, token, &store.store).await;
    let conn = srv.state.db.lock().unwrap();
    let identities: Vec<String> = conn
        .prepare("SELECT identity FROM account_identity UNION ALL SELECT apple_sub FROM account")
        .unwrap()
        .query_map([], |r| r.get(0))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    assert_eq!(identities.len(), 4);
    for identity in identities {
        assert!(identity.starts_with("guest:"));
        assert!(!identity.contains(KEY_A) && !identity.contains(KEY_B));
    }
}

#[tokio::test]
async fn malformed_guest_keys_are_refused() {
    let srv = test_server(true);
    for key in [
        String::new(),
        KEY_A[1..].to_owned(),
        format!("{KEY_A}A"),
        format!("{}=", &KEY_A[1..]),
        format!("{}+", &KEY_A[1..]),
        format!("{} ", &KEY_A[1..]),
        format!("{};", &KEY_A[1..]),
        format!("{}é", &KEY_A[2..]),
    ] {
        let (status, headers, _) = post_cookie(
            &srv.app,
            "/v1/auth/guest",
            None,
            json!({ "guest_key": key }),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{key:?}");
        assert!(headers.get(header::SET_COOKIE).is_none());
    }
    assert_eq!(scalar(&srv, "SELECT COUNT(*) FROM account"), 0);
}

#[tokio::test]
async fn the_cookie_brings_the_account_back_and_can_be_forgotten() {
    let srv = test_server(true);
    let recover = "/v1/auth/guest/recover";

    // Nothing to recover: no cookie, and nothing is created.
    let (status, headers, body) = post_cookie(&srv.app, recover, None, Value::Null).await;
    assert_eq!((status, body), (StatusCode::NO_CONTENT, Value::Null));
    assert!(headers.get(header::SET_COOKIE).is_none());

    let (_, created) = post(
        &srv.app,
        "/v1/auth/guest",
        None,
        json!({ "guest_key": KEY_A }),
    )
    .await;
    let cookie = format!("other=1; drome_guest={KEY_A}; last=2");
    let (status, headers, body) = post_cookie(&srv.app, recover, Some(&cookie), Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["guest_key"], json!(KEY_A));
    assert_eq!(body["account_id"], created["account_id"]);
    assert_eq!(body["email"], Value::Null);
    assert!(set_cookie(&headers).contains("Max-Age=34560000"), "renewed");
    let token = body["access_token"].as_str().unwrap();
    let (status, _) = get(&srv.app, "/v1/entitlement", Some(token)).await;
    assert_eq!(status, StatusCode::OK);

    // Cookies that lead nowhere are dropped, and never make an account.
    for dead in [format!("drome_guest={KEY_B}"), "drome_guest=junk".into()] {
        let (status, headers, _) = post_cookie(&srv.app, recover, Some(&dead), Value::Null).await;
        assert_eq!(status, StatusCode::NO_CONTENT);
        assert!(set_cookie(&headers).contains("Max-Age=0"));
    }
    assert_eq!(scalar(&srv, "SELECT COUNT(*) FROM account"), 1);

    let (status, headers, _) =
        post_cookie(&srv.app, "/v1/auth/guest/forget", None, Value::Null).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert_eq!(
        set_cookie(&headers),
        "drome_guest=; HttpOnly; Secure; SameSite=Strict; Path=/v1/auth/guest; Max-Age=0"
    );
}

/// The cookie comes along by itself, so the content type has to prove that a
/// script of ours sent the request: a form on another site can't send JSON.
#[tokio::test]
async fn cookie_routes_take_json_only() {
    let srv = test_server(true);
    guest(&srv.app, 1).await;
    let send = |route: &str, content_type: Option<&str>| {
        let mut request = Request::builder()
            .method("POST")
            .uri(format!("/v1/auth/guest/{route}"))
            .header("cookie", format!("drome_guest={:0>43}", 1));
        if let Some(value) = content_type {
            request = request.header("content-type", value);
        }
        full_response(&srv.app, request.body(Body::from("{}")).unwrap())
    };
    for route in ["forget", "recover"] {
        for refused in [
            None,
            Some("application/x-www-form-urlencoded"),
            Some("multipart/form-data; boundary=application/json"),
            Some("text/plain; application/json"),
        ] {
            let (status, headers, body) = send(route, refused).await;
            assert_eq!(status, StatusCode::UNSUPPORTED_MEDIA_TYPE, "{refused:?}");
            assert_eq!(body["error"], "json_required");
            assert!(headers.get(header::SET_COOKIE).is_none());
        }
    }
    assert_eq!(scalar(&srv, "SELECT COUNT(*) FROM session"), 1);
    let (status, _, _) = send("recover", Some("application/json; charset=utf-8")).await;
    assert_eq!(status, StatusCode::OK);
    let (status, _, _) = send("forget", Some("Application/JSON")).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
}

#[tokio::test]
async fn old_sessions_are_cleared_away() {
    let clock = Arc::new(AtomicI64::new(NOW));
    let srv = test_server_email(true, reads(&clock), Arc::new(RecordingSender::default()));
    let bystander = guest(&srv.app, 2).await;
    let mut tokens = Vec::new();
    for _ in 0..25 {
        clock.fetch_add(1, Ordering::SeqCst);
        tokens.push(guest(&srv.app, 1).await);
    }
    let works = |token: String| {
        let app = srv.app.clone();
        async move { get(&app, "/v1/entitlement", Some(&token)).await.0 == StatusCode::OK }
    };
    assert!(!works(tokens[4].clone()).await, "past the newest twenty");
    assert!(works(tokens[5].clone()).await);
    assert!(works(tokens[24].clone()).await);
    assert!(works(bystander).await, "counted per account");
    assert_eq!(scalar(&srv, "SELECT COUNT(*) FROM session"), 21);

    // Thirty days on, everything has expired and the next sign-in sweeps up.
    clock.fetch_add(31 * 86_400, Ordering::SeqCst);
    let token = guest(&srv.app, 3).await;
    assert!(works(token).await);
    assert_eq!(scalar(&srv, "SELECT COUNT(*) FROM session"), 1);
}

#[tokio::test]
async fn only_the_insecure_flag_drops_secure_from_the_cookie() {
    let srv = test_server(true);
    let app = build_router(srv.state.clone().with_insecure_cookies(true));
    let (_, headers, _) =
        post_cookie(&app, "/v1/auth/guest", None, json!({ "guest_key": KEY_A })).await;
    let cookie = set_cookie(&headers);
    assert!(!cookie.contains("Secure"), "{cookie}");
    assert!(cookie.contains("HttpOnly; SameSite=Strict"), "{cookie}");
}

#[tokio::test]
async fn a_classroom_can_sign_up_together_but_an_address_is_not_an_account_mill() {
    let clock = Arc::new(AtomicI64::new(NOW));
    let ticking = clock.clone();
    let srv = test_server_email(
        true,
        Arc::new(move || ticking.load(Ordering::SeqCst)),
        Arc::new(RecordingSender::default()),
    );
    let peer = "192.0.2.10:1".parse().unwrap();
    let mut created = 0;
    let mut n = 0;
    // The general anonymous limit alone (120, then 4 a second) would let this
    // loop make well over a thousand accounts.
    for second in 0..300 {
        clock.store(NOW + second, Ordering::SeqCst);
        for _ in 0..4 {
            n += 1;
            let body = json!({ "guest_key": format!("{n:0>43}") });
            let (status, body) =
                json_request_from_peer(&srv.app, "/v1/auth/guest", peer, &[], body).await;
            match status {
                StatusCode::OK => created += 1,
                _ => assert_eq!(body["error"], "rate_limited"),
            }
        }
        if second == 14 {
            assert_eq!(created, 60, "sixty in a row, none turned away");
        }
    }
    assert!((100..=110).contains(&created), "created {created}");

    // Coming back with a known key is not a new account and is never charged.
    let known = json!({ "guest_key": format!("{:0>43}", 1) });
    let (status, _) = json_request_from_peer(&srv.app, "/v1/auth/guest", peer, &[], known).await;
    assert_eq!(status, StatusCode::OK);
    // Neither is another network.
    let (status, _) = json_request_from_peer(
        &srv.app,
        "/v1/auth/guest",
        "198.51.100.1:1".parse().unwrap(),
        &[],
        json!({ "guest_key": KEY_B }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
}

#[tokio::test]
async fn deleting_a_guest_leaves_nothing_and_clears_the_cookie() {
    let srv = test_server(true);
    let token = guest(&srv.app, 1).await;
    create_group(&srv.app, &token).await;
    let request = Request::builder()
        .method("DELETE")
        .uri("/v1/account")
        .header("authorization", format!("Bearer {token}"))
        .body(Body::empty())
        .unwrap();
    let (status, headers, _) = full_response(&srv.app, request).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert!(set_cookie(&headers).starts_with("drome_guest=;"));
    assert!(set_cookie(&headers).ends_with("Path=/v1/auth/guest; Max-Age=0"));
    for table in ["account", "account_identity", "session", "groups"] {
        assert_eq!(scalar(&srv, &format!("SELECT COUNT(*) FROM {table}")), 0);
    }
    // The old cookie recovers nothing.
    let cookie = format!("drome_guest={:0>43}", 1);
    let (status, _, _) =
        post_cookie(&srv.app, "/v1/auth/guest/recover", Some(&cookie), json!({})).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
}

// --- adding an email -------------------------------------------------------

struct EmailServer {
    srv: TestServer,
    mail: Arc<RecordingSender>,
    clock: Arc<AtomicI64>,
}

impl EmailServer {
    fn new() -> Self {
        let clock = Arc::new(AtomicI64::new(NOW));
        let mail = Arc::new(RecordingSender::default());
        Self {
            srv: test_server_email(true, reads(&clock), mail.clone()),
            mail,
            clock,
        }
    }

    async fn code(&self, email: &str) -> String {
        // Past the resend wait of any earlier code.
        self.clock.fetch_add(31, Ordering::SeqCst);
        let (status, _) = post(
            &self.srv.app,
            "/v1/auth/email/request",
            None,
            json!({ "email": email }),
        )
        .await;
        assert_eq!(status, StatusCode::NO_CONTENT);
        self.mail.code_for(email).expect("a code")
    }

    async fn attach(&self, token: &str, email: &str, code: &str) -> (StatusCode, Value) {
        post(
            &self.srv.app,
            "/v1/account/email",
            Some(token),
            json!({ "email": email, "code": code }),
        )
        .await
    }

    async fn verify(&self, email: &str, code: &str) -> (StatusCode, Value) {
        post(
            &self.srv.app,
            "/v1/auth/email/verify",
            None,
            json!({ "email": email, "code": code }),
        )
        .await
    }
}

#[tokio::test]
async fn a_guest_adds_an_email_and_keeps_the_account() {
    let s = EmailServer::new();
    let (_, session) = post(
        &s.srv.app,
        "/v1/auth/guest",
        None,
        json!({ "guest_key": KEY_A }),
    )
    .await;
    let token = session["access_token"].as_str().unwrap();
    assert!(s.mail.signups().is_empty(), "guests are not announced");

    // Weeks later is fine: a guest has nothing to sign in again with.
    s.clock.fetch_add(20 * 86_400, Ordering::SeqCst);
    let code = s.code("sam@example.test").await;
    let wrong = if code == "000000" { "111111" } else { "000000" };
    let (status, body) = s.attach(token, "sam@example.test", wrong).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(body["error"], "bad_code");

    let (status, body) = s.attach(token, " Sam@Example.test ", &code).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(
        body,
        json!({ "account_id": session["account_id"], "email": "sam@example.test" })
    );
    let announced = vec![(
        "ops@drome.test".to_owned(),
        Some("sam@example.test".to_owned()),
    )];
    assert_eq!(s.mail.signups(), announced);

    // The email and the key now both lead here, and nobody is announced twice.
    let code = s.code("sam@example.test").await;
    let (_, by_email) = s.verify("sam@example.test", &code).await;
    assert_eq!(by_email["account_id"], session["account_id"]);
    let (_, by_key) = post(
        &s.srv.app,
        "/v1/auth/guest",
        None,
        json!({ "guest_key": KEY_A }),
    )
    .await;
    assert_eq!(by_key["account_id"], session["account_id"]);
    let fresh = by_key["access_token"].as_str().unwrap();
    let code = s.code("sam@example.test").await;
    let (status, _) = s.attach(fresh, "sam@example.test", &code).await;
    assert_eq!(status, StatusCode::OK, "adding it again is harmless");
    assert_eq!(s.mail.signups(), announced);
}

#[tokio::test]
async fn an_email_with_its_own_account_leaves_the_code_unspent() {
    let s = EmailServer::new();
    let code = s.code("sam@example.test").await;
    let (_, existing) = s.verify("sam@example.test", &code).await;

    let token = guest(&s.srv.app, 1).await;
    let code = s.code("sam@example.test").await;
    let (status, body) = s.attach(&token, "sam@example.test", &code).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(body["error"], "identity_already_linked");

    let (status, body) = s.verify("sam@example.test", &code).await;
    assert_eq!(status, StatusCode::OK, "same code still works: {body}");
    assert_eq!(body["account_id"], existing["account_id"]);
    assert_eq!(s.mail.signups().len(), 1, "only the first sign-up");
    // And only once.
    let (status, _) = s.verify("sam@example.test", &code).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn an_old_session_cannot_add_a_second_email_to_a_real_account() {
    let s = EmailServer::new();
    let code = s.code("sam@example.test").await;
    let (_, session) = s.verify("sam@example.test", &code).await;
    let token = session["access_token"].as_str().unwrap();

    s.clock.fetch_add(11 * 60, Ordering::SeqCst);
    let code = s.code("thief@example.test").await;
    let (status, body) = s.attach(token, "thief@example.test", &code).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(body["error"], "recent_auth_required");

    // Fresh proof makes it possible, and the refusal didn't spend the code.
    let mine = s.code("sam@example.test").await;
    let (_, session) = s.verify("sam@example.test", &mine).await;
    let token = session["access_token"].as_str().unwrap();
    let (status, _) = s.attach(token, "thief@example.test", &code).await;
    assert_eq!(status, StatusCode::OK);
}

// --- config, seasons, invites ----------------------------------------------

#[tokio::test]
async fn web_config_describes_the_pass_and_the_seasons() {
    let srv = test_server(true);
    let (status, body) = get(&srv.app, "/v1/web/config", None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        body,
        json!({
            "group_pass": {
                "enabled": false,
                "price_cents": 1900,
                "currency": "usd",
                "free_members": 5,
                "max_members": 100,
            },
            "seasons": [{
                "id": "lent-2027",
                "name": "Lent 2027",
                "start_date": "2027-02-10",
                "length_days": 75,
                "open": false,
            }],
        })
    );
    let stripe = Arc::new(FakeCheckout::default());
    let app = build_router(
        srv.state
            .clone()
            .with_group_pass(pass(&stripe, 2_500))
            .with_open_seasons(vec!["lent-2027"]),
    );
    let (_, body) = get(&app, "/v1/web/config", None).await;
    assert_eq!(body["group_pass"]["enabled"], json!(true));
    assert_eq!(body["group_pass"]["price_cents"], json!(2500));
    assert_eq!(body["seasons"][0]["open"], json!(true));
}

#[tokio::test]
async fn groups_carry_their_season_and_start_date() {
    let srv = test_server(true);
    let app = build_router(srv.state.clone().with_open_seasons(vec!["lent-2027"]));
    let token = guest(&app, 1).await;
    let create = |extra: Value| {
        let mut body = json!({ "name": "Oasis", "display_name": "Org" });
        body.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        post(&app, "/v1/groups", Some(&token), body)
    };

    for (extra, season, start) in [
        (json!({}), Value::Null, Value::Null),
        (
            json!({ "start_date": "2027-03-01" }),
            Value::Null,
            json!("2027-03-01"),
        ),
        (
            json!({ "season": "lent-2027" }),
            json!("lent-2027"),
            json!("2027-02-10"),
        ),
        (
            json!({ "season": "lent-2027", "start_date": "2027-02-10" }),
            json!("lent-2027"),
            json!("2027-02-10"),
        ),
    ] {
        let (status, created) = create(extra.clone()).await;
        assert_eq!(status, StatusCode::OK, "{extra}: {created}");
        let id = created["id"].as_str().unwrap();
        let code = created["invite_code"].as_str().unwrap();
        let (_, detail) = get(&app, &format!("/v1/groups/{id}"), Some(&token)).await;
        let (_, list) = get(&app, "/v1/groups", Some(&token)).await;
        let listed = list["groups"]
            .as_array()
            .unwrap()
            .iter()
            .find(|g| g["id"] == id)
            .unwrap();
        let (_, invite) = open_invite(&app, code).await;
        let joined = join(&app, &token, code, "Org").await;
        for response in [&created, &detail, listed, &invite, &joined] {
            assert_eq!(response["season"], season, "{response}");
            assert_eq!(response["start_date"], start, "{response}");
        }
    }

    for bad in [
        json!({ "start_date": "2027-2-1" }),
        json!({ "start_date": "2027-02-30" }),
        json!({ "season": "advent-1999" }),
        json!({ "season": "lent-2027", "start_date": "2027-02-11" }),
    ] {
        let (status, _) = create(bad.clone()).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{bad}");
    }
    // Known, but not open here.
    let (status, _) = post(
        &srv.app,
        "/v1/groups",
        Some(&token),
        json!({ "name": "Oasis", "display_name": "Org", "season": "lent-2027" }),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn an_invite_shows_exactly_the_documented_fields() {
    let srv = test_server(true);
    let organizer = guest(&srv.app, 1).await;
    let (_, code) = create_group(&srv.app, &organizer).await;
    let friend = guest(&srv.app, 2).await;
    join(&srv.app, &friend, &code, "Friend").await;

    let (status, body) = open_invite(&srv.app, &code.to_lowercase()).await;
    assert_eq!(status, StatusCode::OK);
    // Whole-body equality: a new field here has to be a decision.
    assert_eq!(
        body,
        json!({
            "group_name": "Oasis",
            "organizer_name": "Org",
            "member_count": 2,
            "season": null,
            "start_date": null,
            "full": false,
        })
    );
    assert_eq!(counted(&srv, "link_open"), 1);

    let (status, _) = open_invite(&srv.app, "ZZZZZZZZ").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    // A code in a path would end up in the web server's access log.
    let (status, _) = get(&srv.app, &format!("/v1/invites/{code}"), None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(counted(&srv, "link_open"), 1, "unknown codes don't count");
}

#[tokio::test]
async fn public_routes_are_limited_per_address() {
    let srv = common::test_server_with_clock(true, NOW);
    let request = |ip: &str| {
        Request::builder()
            .method("POST")
            .uri("/v1/invites")
            .header("content-type", "application/json")
            .extension(axum::extract::ConnectInfo(
                format!("{ip}:1").parse::<std::net::SocketAddr>().unwrap(),
            ))
            .body(Body::from(r#"{"code":"ZZZZZZZZ"}"#))
            .unwrap()
    };
    let mut refused_after = None;
    for n in 0..400 {
        let (status, _, _) = full_response(&srv.app, request("192.0.2.1")).await;
        if status == StatusCode::TOO_MANY_REQUESTS {
            refused_after = Some(n);
            break;
        }
    }
    assert_eq!(refused_after, Some(240));
    let (status, _, _) = full_response(&srv.app, request("192.0.2.2")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    let mut refused = false;
    for _ in 0..400 {
        let (status, _) = json_request_from_peer(
            &srv.app,
            "/v1/count",
            "192.0.2.1:1".parse().unwrap(),
            &[],
            json!({ "event": "start" }),
        )
        .await;
        refused |= status == StatusCode::TOO_MANY_REQUESTS;
    }
    assert!(refused);
    assert_eq!(counted(&srv, "start"), 300);
}

// --- the group pass --------------------------------------------------------

#[tokio::test]
async fn the_sixth_person_waits_and_learns_nothing_about_the_group() {
    let p = PassServer::new();
    let organizer = guest(&p.app, 0).await;
    let (group, code) = create_group(&p.app, &organizer).await;
    for n in 1..5 {
        let token = guest(&p.app, n).await;
        let body = join(&p.app, &token, &code, &format!("M{n}")).await;
        assert_eq!(body["status"], "member");
    }
    let (_, invite) = open_invite(&p.app, &code).await;
    assert_eq!(invite["full"], json!(true));

    let sixth = guest(&p.app, 5).await;
    let body = join(&p.app, &sixth, &code, "SECRETNAME").await;
    assert_eq!(
        body,
        json!({
            "id": group,
            "name": "Oasis",
            "invite_code": code,
            "season": null,
            "start_date": null,
            "status": "waiting",
        })
    );

    // Waiting: 404 for the group like any outsider, no nudging, no checkout.
    let (status, _) = get(&p.app, &format!("/v1/groups/{group}"), Some(&sixth)).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    for (uri, body) in [
        ("nudge", json!({ "to_member_handle": "x" })),
        ("pass/checkout", Value::Null),
    ] {
        let uri = format!("/v1/groups/{group}/{uri}");
        let (status, _) = post(&p.app, &uri, Some(&sixth), body).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{uri}");
    }
    let (_, list) = get(&p.app, "/v1/groups", Some(&sixth)).await;
    assert_eq!(
        list,
        json!({
            "groups": [],
            "waiting": [{
                "id": group,
                "name": "Oasis",
                "invite_code": code,
                "my_display_name": "SECRETNAME",
                "season": null,
                "start_date": null,
            }],
        })
    );

    // The group sees one person waiting, not who.
    let (_, detail) = get(&p.app, &format!("/v1/groups/{group}"), Some(&organizer)).await;
    assert_eq!(
        detail["pass"],
        json!({ "active": false, "needed": true, "waiting_count": 1 })
    );
    assert_eq!(detail["is_organizer"], json!(true));
    assert_eq!(detail["members"].as_array().unwrap().len(), 5);
    assert!(!detail.to_string().contains("SECRETNAME"));
    let member = guest(&p.app, 1).await;
    let (_, detail) = get(&p.app, &format!("/v1/groups/{group}"), Some(&member)).await;
    assert_eq!(detail["is_organizer"], json!(false));
    let (_, invite) = open_invite(&p.app, &code).await;
    assert_eq!(invite["member_count"], json!(5));

    // Joining again is a rename, not a second place in line or a second join.
    let body = join(&p.app, &sixth, &code, "Six").await;
    assert_eq!(body["status"], "waiting");
    assert_eq!(scalar(&p.srv, "SELECT COUNT(*) FROM group_waiting"), 1);
    assert_eq!(counted(&p.srv, "join"), 5);
}

#[tokio::test]
async fn a_free_seat_goes_to_whoever_waited_longest() {
    let p = PassServer::new();
    let mut tokens = vec![guest(&p.app, 0).await];
    let (group, code) = create_group(&p.app, &tokens[0]).await;
    for n in 1..9 {
        let token = guest(&p.app, n).await;
        join(&p.app, &token, &code, &format!("M{n}")).await;
        tokens.push(token);
    }
    // Waiting: M5, M6, M7, M8. M6 gives up.
    let leave = format!("/v1/groups/{group}/leave");
    let (status, _) = post(&p.app, &leave, Some(&tokens[6]), Value::Null).await;
    assert_eq!(status, StatusCode::NO_CONTENT);

    // A member leaves: M5 is in.
    post(&p.app, &leave, Some(&tokens[2]), Value::Null).await;
    assert_eq!(
        member_names(&p.app, &tokens[5], &group).await,
        ["Org", "M1", "M3", "M4", "M5"]
    );
    // Someone who left and comes back starts at the end of the line.
    let body = join(&p.app, &tokens[2], &code, "M2").await;
    assert_eq!(body["status"], "waiting");

    // A member deletes their account: M7 is in.
    let (status, _) = json_request(
        &p.app,
        "DELETE",
        "/v1/account",
        Some(&tokens[3]),
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    // The organizer leaves: M8 is in, and the longest-standing member can now
    // buy the pass for M2.
    post(&p.app, &leave, Some(&tokens[0]), Value::Null).await;
    assert_eq!(
        member_names(&p.app, &tokens[8], &group).await,
        ["M1", "M4", "M5", "M7", "M8"]
    );
    let (_, detail) = get(&p.app, &format!("/v1/groups/{group}"), Some(&tokens[1])).await;
    assert_eq!(detail["is_organizer"], json!(true));
    assert_eq!(detail["pass"]["waiting_count"], json!(1));

    // Deleting the account of someone waiting just takes them off the line.
    json_request(
        &p.app,
        "DELETE",
        "/v1/account",
        Some(&tokens[2]),
        Value::Null,
    )
    .await;
    assert_eq!(scalar(&p.srv, "SELECT COUNT(*) FROM group_waiting"), 0);

    // Everyone leaves; the group goes with them.
    for n in [1, 4, 5, 7, 8] {
        post(&p.app, &leave, Some(&tokens[n]), Value::Null).await;
    }
    assert_eq!(scalar(&p.srv, "SELECT COUNT(*) FROM groups"), 0);
}

#[tokio::test]
async fn only_the_organizer_of_a_group_that_needs_it_can_open_checkout() {
    let p = PassServer::new();
    let organizer = guest(&p.app, 0).await;
    let (group, code) = create_group(&p.app, &organizer).await;
    let member = guest(&p.app, 1).await;
    join(&p.app, &member, &code, "M1").await;
    let outsider = guest(&p.app, 2).await;
    let uri = format!("/v1/groups/{group}/pass/checkout");

    let (status, body) = post(&p.app, &uri, Some(&member), Value::Null).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(body["error"], "not_organizer");
    let (status, _) = post(&p.app, &uri, Some(&outsider), Value::Null).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = post(&p.app, &uri, None, Value::Null).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert!(p.stripe.requests.lock().unwrap().is_empty());

    let (status, body) = post(&p.app, &uri, Some(&organizer), Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, json!({ "url": "https://checkout.example/cs_test_1" }));
    let requests = p.stripe.requests.lock().unwrap().clone();
    let req = &requests[0];
    assert_eq!(
        req.success_url,
        format!("https://drome.day/app/#group={group}&pass=ok")
    );
    assert_eq!(
        req.cancel_url,
        format!("https://drome.day/app/#group={group}&pass=cancel")
    );
    assert!(req.expires_at_epoch >= NOW + 30 * 60);
    assert!(req.expires_at_epoch <= NOW + 24 * 3_600);
    let form = req.form();
    let field = |name: &str| {
        let found = form.iter().find(|(k, _)| *k == name);
        found.map(|(_, v)| v.as_str())
    };
    assert_eq!(field("mode"), Some("payment"));
    assert_eq!(field("client_reference_id"), Some(group.as_str()));
    assert_eq!(field("metadata[group_id]"), Some(group.as_str()));
    assert_eq!(
        field("line_items[0][price_data][unit_amount]"),
        Some("1900")
    );
    assert_eq!(field("line_items[0][price_data][currency]"), Some("usd"));
    // Stripe hears the group's id, never its name or anybody's.
    let sent = format!("{form:?}");
    assert!(!sent.contains("Oasis") && !sent.contains("Org"), "{sent}");
}

#[tokio::test]
async fn a_failed_checkout_is_a_clean_error() {
    let p = PassServer::with_provider(FakeCheckout {
        fail: true,
        ..Default::default()
    });
    let organizer = guest(&p.app, 0).await;
    let (group, _) = create_group(&p.app, &organizer).await;
    let uri = format!("/v1/groups/{group}/pass/checkout");
    let (status, _) = post(&p.app, &uri, Some(&organizer), Value::Null).await;
    assert_eq!(status, StatusCode::BAD_GATEWAY);
}

/// Today's iPhone and Android apps take any 200 for "you're in".
#[tokio::test]
async fn an_app_that_cannot_show_waiting_is_told_the_group_is_full() {
    let p = PassServer::new();
    let (_, _, code) = crowded_group(&p).await;
    let waiting = "SELECT COUNT(*) FROM group_waiting";
    let (line, joins) = (scalar(&p.srv, waiting), counted(&p.srv, "join"));
    let old_join = |token: String, code: String| {
        let app = p.app.clone();
        async move {
            let body = json!({ "invite_code": code, "display_name": "Old app" });
            post(&app, "/v1/groups/join", Some(&token), body).await
        }
    };

    let newcomer = guest(&p.app, 20).await;
    let (status, body) = old_join(newcomer.clone(), code.clone()).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(body["error"], "group_full");
    // The apps show the message as it is.
    let message = body["message"].as_str().unwrap();
    assert!(message.starts_with("This group is full right now."));
    assert_eq!(scalar(&p.srv, waiting), line, "not put in line unawares");
    assert_eq!(counted(&p.srv, "join"), joins);

    // Someone in line from the browser keeps their place.
    let seventh = guest(&p.app, 6).await;
    let (status, _) = old_join(seventh, code.clone()).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(scalar(&p.srv, waiting), line);
    assert_eq!(
        scalar(
            &p.srv,
            "SELECT COUNT(*) FROM group_waiting WHERE display_name = 'Old app'"
        ),
        0
    );
    // A member who types the code again is still just a member.
    let member = guest(&p.app, 1).await;
    let (status, body) = old_join(member, code).await;
    assert_eq!(
        (status, &body["status"]),
        (StatusCode::OK, &json!("member"))
    );

    // A group made by such an app never needs a pass.
    let (_, group) = post(
        &p.app,
        "/v1/groups",
        Some(&newcomer),
        json!({ "name": "Old", "display_name": "Org" }),
    )
    .await;
    let code = group["invite_code"].as_str().unwrap();
    for n in 21..28 {
        let token = guest(&p.app, n).await;
        let (status, body) = old_join(token, code.to_owned()).await;
        assert_eq!(status, StatusCode::OK, "{body}");
    }
}

/// Fills a group past its free seats. Returns (organizer, group, code).
async fn crowded_group(p: &PassServer) -> (String, String, String) {
    let organizer = guest(&p.app, 0).await;
    let (group, code) = create_group(&p.app, &organizer).await;
    for n in 1..8 {
        let token = guest(&p.app, n).await;
        join(&p.app, &token, &code, &format!("M{n}")).await;
    }
    (organizer, group, code)
}

#[tokio::test]
async fn a_payment_admits_everyone_waiting_in_order_and_for_good() {
    let p = PassServer::new();
    let (organizer, group, code) = crowded_group(&p).await;
    let session = p.open_checkout(&organizer, &group).await;
    assert_eq!(member_names(&p.app, &organizer, &group).await.len(), 5);

    let event = paid_event("evt_1", &session, &group);
    let (status, body) = p.deliver(&event).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, json!({ "received": true }));
    let everyone = ["Org", "M1", "M2", "M3", "M4", "M5", "M6", "M7"];
    assert_eq!(member_names(&p.app, &organizer, &group).await, everyone);
    let (_, detail) = get(&p.app, &format!("/v1/groups/{group}"), Some(&organizer)).await;
    assert_eq!(
        detail["pass"],
        json!({ "active": true, "needed": false, "waiting_count": 0 })
    );

    // The next person walks straight in, and there is nothing left to buy.
    let late = guest(&p.app, 8).await;
    let body = join(&p.app, &late, &code, "M8").await;
    assert_eq!(body["status"], "member");
    let uri = format!("/v1/groups/{group}/pass/checkout");
    let (status, body) = post(&p.app, &uri, Some(&organizer), Value::Null).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(body["error"], "pass_already_active");

    // Redelivery, and a second event about the same payment, change nothing.
    let mut second = event.clone();
    second["id"] = json!("evt_2");
    second["type"] = json!("checkout.session.async_payment_succeeded");
    for event in [&event, &second] {
        let (status, _) = p.deliver(event).await;
        assert_eq!(status, StatusCode::OK);
    }
    assert_eq!(scalar(&p.srv, "SELECT COUNT(*) FROM group_pass_payment"), 1);

    // A refund is noted. Nobody is put out and the pass stays.
    let refund = json!({
        "id": "evt_3",
        "type": "charge.refunded",
        "data": { "object": {
            "id": "ch_1", "payment_intent": "pi_test_1", "amount_refunded": 1900,
        } },
    });
    let (status, _) = p.deliver(&refund).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        scalar(&p.srv, "SELECT refunded_cents FROM group_pass_payment"),
        1900
    );
    let (_, detail) = get(&p.app, &format!("/v1/groups/{group}"), Some(&organizer)).await;
    assert_eq!(detail["pass"]["active"], json!(true));
    assert_eq!(detail["members"].as_array().unwrap().len(), 9);
}

#[tokio::test]
async fn an_open_payment_page_is_handed_out_again() {
    let p = PassServer::new();
    let (organizer, group, _) = crowded_group(&p).await;
    let first = p.open_checkout(&organizer, &group).await;
    let expires = p.stripe.requests.lock().unwrap()[0].expires_at_epoch;

    // Until its last second, also at a new price: the offer stands.
    p.clock.store(expires - 1, Ordering::SeqCst);
    let app = build_router(p.srv.state.clone().with_group_pass(pass(&p.stripe, 2_900)));
    let uri = format!("/v1/groups/{group}/pass/checkout");
    let (_, body) = post(&app, &uri, Some(&organizer), Value::Null).await;
    assert_eq!(
        body,
        json!({ "url": format!("https://checkout.example/{first}") })
    );
    assert_eq!(p.stripe.requests.lock().unwrap().len(), 1);

    p.clock.store(expires, Ordering::SeqCst);
    let second = p.open_checkout(&organizer, &group).await;
    assert_ne!(first, second);

    // A page Stripe calls dead is not handed out again, and the new one is not
    // the same request, which Stripe would answer with the dead page.
    for (n, kind) in ["expired", "async_payment_failed"].into_iter().enumerate() {
        let open = p.open_checkout(&organizer, &group).await;
        let (status, _) = p
            .deliver(&json!({
                "id": format!("evt_dead_{n}"),
                "type": format!("checkout.session.{kind}"),
                "data": { "object": { "id": open } },
            }))
            .await;
        assert_eq!(status, StatusCode::OK);
        assert_ne!(p.open_checkout(&organizer, &group).await, open, "{kind}");
    }
    let requests = p.stripe.requests.lock().unwrap();
    let mut keys: Vec<_> = requests.iter().map(|r| &r.idempotency_key).collect();
    keys.dedup();
    assert_eq!(keys.len(), 4);
}

#[tokio::test]
async fn a_payment_that_buys_nothing_is_marked_for_a_refund() {
    let p = PassServer::new();
    let (organizer, group, _) = crowded_group(&p).await;
    let first = p.open_checkout(&organizer, &group).await;
    p.clock.fetch_add(2 * 3_600, Ordering::SeqCst);
    let second = p.open_checkout(&organizer, &group).await;
    let to_refund = |p: &PassServer| {
        let report = stats::report(&p.srv.state.db.lock().unwrap(), NOW).unwrap();
        let line = report
            .lines()
            .find(|l| l.starts_with("Payments to refund in Stripe:"))
            .unwrap_or_else(|| panic!("no refund line in:\n{report}"));
        line.rsplit(' ').next().unwrap().parse::<i64>().unwrap()
    };

    p.deliver(&paid_event("evt_1", &first, &group)).await;
    assert_eq!(to_refund(&p), 0);
    let mut again = paid_event("evt_2", &second, &group);
    again["data"]["object"]["payment_intent"] = json!("pi_test_2");
    let (status, _) = p.deliver(&again).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(to_refund(&p), 1);
    // Hearing of either one again changes nothing.
    again["id"] = json!("evt_3");
    p.deliver(&again).await;
    p.deliver(&paid_event("evt_4", &first, &group)).await;
    assert_eq!(to_refund(&p), 1);

    // Paid for a group that was deleted meanwhile.
    let other = guest(&p.app, 30).await;
    let (gone, _) = create_group(&p.app, &other).await;
    let session = p.open_checkout(&other, &gone).await;
    post(
        &p.app,
        &format!("/v1/groups/{gone}/leave"),
        Some(&other),
        Value::Null,
    )
    .await;
    let mut late = paid_event("evt_5", &session, &gone);
    late["data"]["object"]["payment_intent"] = json!("pi_test_3");
    p.deliver(&late).await;
    assert_eq!(to_refund(&p), 2);

    let refund = json!({
        "id": "evt_6",
        "type": "charge.refunded",
        "data": { "object": { "payment_intent": "pi_test_2", "amount_refunded": 1900 } },
    });
    p.deliver(&refund).await;
    assert_eq!(to_refund(&p), 1);
}

#[tokio::test]
async fn slow_payment_methods_count_when_the_money_arrives() {
    let p = PassServer::new();
    let (organizer, group, _) = crowded_group(&p).await;
    let session = p.open_checkout(&organizer, &group).await;
    let mut event = paid_event("evt_1", &session, &group);
    event["data"]["object"]["payment_status"] = json!("unpaid");
    p.deliver(&event).await;
    assert_eq!(member_names(&p.app, &organizer, &group).await.len(), 5);

    event["id"] = json!("evt_2");
    event["type"] = json!("checkout.session.async_payment_succeeded");
    event["data"]["object"]["payment_status"] = json!("paid");
    p.deliver(&event).await;
    assert_eq!(member_names(&p.app, &organizer, &group).await.len(), 8);
}

#[tokio::test]
async fn payments_that_do_not_match_the_offer_change_nothing() {
    let p = PassServer::new();
    let (organizer, group, _) = crowded_group(&p).await;
    let session = p.open_checkout(&organizer, &group).await;
    let other = guest(&p.app, 20).await;
    let (other_group, _) = create_group(&p.app, &other).await;

    let object = |path: &str, value: Value| {
        let mut event = paid_event(&format!("evt_{path}_{value}"), &session, &group);
        *event
            .pointer_mut(&format!("/data/object/{path}"))
            .expect("field") = value;
        event
    };
    let mut events = vec![
        object("amount_total", json!(100)),
        object("currency", json!("jpy")),
        object("client_reference_id", json!(other_group)),
        object("client_reference_id", Value::Null),
        object("metadata/group_id", json!(other_group)),
        object("metadata/product", json!("something else")),
        object("metadata", Value::Null),
        paid_event("evt_wrong_group", &session, &other_group),
        paid_event("evt_no_group", "cs_unknown", "no-such-group"),
    ];
    events.push(json!({ "id": "evt_x", "type": "invoice.paid", "data": { "object": {} } }));
    for event in &events {
        let (status, _) = p.deliver(event).await;
        assert_eq!(status, StatusCode::OK, "{event}");
    }
    assert_eq!(
        scalar(
            &p.srv,
            "SELECT COUNT(*) FROM groups WHERE pass_paid_at_epoch IS NOT NULL"
        ),
        0
    );

    // The real one still goes through afterwards, at the price it was offered
    // at, even though the price has gone up since.
    let app = build_router(p.srv.state.clone().with_group_pass(pass(&p.stripe, 2_900)));
    let body = paid_event("evt_good", &session, &group).to_string();
    let (status, _) = deliver_raw(&app, &format!("t={NOW},v1={}", sign(&body, NOW)), body).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(member_names(&app, &organizer, &group).await.len(), 8);
}

#[tokio::test]
async fn unsigned_webhooks_are_refused() {
    let p = PassServer::new();
    let (organizer, group, _) = crowded_group(&p).await;
    let session = p.open_checkout(&organizer, &group).await;
    let body = paid_event("evt_1", &session, &group).to_string();
    let stale = NOW - 301;
    for signature in [
        String::new(),
        format!("t={NOW},v1={}", "0".repeat(64)),
        format!("t={NOW},v1={}", sign("something else", NOW)),
        format!("t={stale},v1={}", sign(&body, stale)),
    ] {
        let (status, reply) = deliver_raw(&p.app, &signature, body.clone()).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{signature}");
        assert_eq!(reply["error"], "bad_signature");
    }
    assert_eq!(scalar(&p.srv, "SELECT COUNT(*) FROM stripe_event"), 0);
    // Without a signing secret there is no such route.
    let (status, _) = deliver_raw(&p.srv.app, "t=1,v1=00", body).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn groups_made_while_the_pass_was_off_never_need_one() {
    let p = PassServer::new();
    let off = &p.srv.app;
    let organizer = guest(off, 0).await;
    let (group, code) = create_group(off, &organizer).await;

    // The pass goes on. This group keeps growing regardless.
    for n in 1..8 {
        let token = guest(&p.app, n).await;
        let body = join(&p.app, &token, &code, &format!("M{n}")).await;
        assert_eq!(body["status"], "member");
    }
    let (_, detail) = get(&p.app, &format!("/v1/groups/{group}"), Some(&organizer)).await;
    assert_eq!(
        detail["pass"],
        json!({ "active": false, "needed": false, "waiting_count": 0 })
    );
    let uri = format!("/v1/groups/{group}/pass/checkout");
    let (status, body) = post(&p.app, &uri, Some(&organizer), Value::Null).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(body["error"], "pass_not_needed");
}

#[tokio::test]
async fn switching_the_pass_off_lets_everyone_in_and_still_honours_payments() {
    let p = PassServer::new();
    let (organizer, group, _) = crowded_group(&p).await;
    let session = p.open_checkout(&organizer, &group).await;

    // What `main` does at startup with GROUP_PASS_ENABLED unset.
    let off = GroupPass::new(None, Some(WEBHOOK_SECRET.to_owned()), 1_900);
    groups::admit_all_waiting(&mut p.srv.state.db.lock().unwrap(), &off).unwrap();
    let app = build_router(p.srv.state.clone().with_group_pass(off));
    assert_eq!(member_names(&app, &organizer, &group).await.len(), 8);

    // The organizer was on the payment page at the time.
    let body = paid_event("evt_1", &session, &group).to_string();
    let (status, _) = deliver_raw(&app, &format!("t={NOW},v1={}", sign(&body, NOW)), body).await;
    assert_eq!(status, StatusCode::OK);
    let (_, detail) = get(&app, &format!("/v1/groups/{group}"), Some(&organizer)).await;
    assert_eq!(detail["pass"]["active"], json!(true));
}

/// The version before the line existed runs for a while after a rollback.
#[tokio::test]
async fn a_rollback_and_back_leaves_the_line_working() {
    let p = PassServer::new();
    let (organizer, group, _) = crowded_group(&p).await; // In line: M5, M6, M7.
    {
        // That version lets M6 in, and deletes M5's account and an empty group,
        // without a look at the line.
        let conn = p.srv.state.db.lock().unwrap();
        conn.execute_batch(&format!(
            "CREATE TEMP TABLE named AS SELECT display_name, account_id FROM group_waiting;
             INSERT INTO membership (account_id, group_id, joined_at_epoch, display_name,
                                     member_handle)
                 SELECT account_id, '{group}', {NOW}, 'M6 again', 'h6' FROM named
                 WHERE display_name = 'M6';
             DELETE FROM session
                 WHERE account_id = (SELECT account_id FROM named WHERE display_name = 'M5');
             DELETE FROM account_identity
                 WHERE account_id = (SELECT account_id FROM named WHERE display_name = 'M5');
             DELETE FROM account
                 WHERE id = (SELECT account_id FROM named WHERE display_name = 'M5');
             INSERT INTO group_waiting (account_id, group_id, joined_at_epoch, display_name)
                 SELECT account_id, 'gone', {NOW}, 'M7' FROM named WHERE display_name = 'M7';"
        ))
        .expect("an account in line can be deleted");
    }
    // Startup, then the payment.
    let pass = pass(&p.stripe, 1_900);
    groups::admit_all_waiting(&mut p.srv.state.db.lock().unwrap(), &pass).unwrap();
    assert_eq!(scalar(&p.srv, "SELECT COUNT(*) FROM group_waiting"), 1);
    let session = p.open_checkout(&organizer, &group).await;
    let (status, _) = p.deliver(&paid_event("evt_1", &session, &group)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        member_names(&p.app, &organizer, &group).await,
        ["Org", "M1", "M2", "M3", "M4", "M6 again", "M7"]
    );
    assert_eq!(scalar(&p.srv, "SELECT COUNT(*) FROM group_waiting"), 0);
}

/// One group that can't be settled must neither hold up the others nor keep
/// the whole server down.
#[tokio::test]
async fn the_server_starts_even_when_settling_fails() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("server.sqlite");
    let conn = db::open(path.to_str().unwrap()).unwrap();
    conn.execute_batch(
        "INSERT INTO account (id, apple_sub, created_at_epoch) VALUES (1, 'a', 0), (2, 'b', 0);
         INSERT INTO groups (id, name, invite_code, created_by_account, created_at_epoch)
             VALUES ('bad', 'Bad', 'AAAAAAAA', 1, 0), ('good', 'Good', 'BBBBBBBB', 1, 0);
         INSERT INTO membership VALUES (1, 'bad', 0, 'A', 'h1'), (1, 'good', 0, 'A', 'h2');
         INSERT INTO group_waiting (account_id, group_id, joined_at_epoch, display_name)
             VALUES (2, 'bad', 0, 'B'), (2, 'good', 0, 'B');
         CREATE TRIGGER broken BEFORE INSERT ON membership WHEN NEW.group_id = 'bad'
             BEGIN SELECT RAISE(ABORT, 'broken'); END;",
    )
    .unwrap();
    let port = std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let mut server = std::process::Command::new(env!("CARGO_BIN_EXE_drome-server"))
        .env_clear()
        .env("DROME_DB", &path)
        .env("DROME_BIND", format!("127.0.0.1:{port}"))
        .stderr(std::process::Stdio::null())
        .spawn()
        .unwrap();
    let mut up = false;
    for _ in 0..200 {
        up = std::net::TcpStream::connect(("127.0.0.1", port)).is_ok();
        if up || server.try_wait().unwrap().is_some() {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    let _ = server.kill();
    let _ = server.wait();
    assert!(up, "the server must be reachable");
    let members = |group: &str| -> i64 {
        conn.query_row(
            "SELECT COUNT(*) FROM membership WHERE group_id = ?1",
            [group],
            |r| r.get(0),
        )
        .unwrap()
    };
    assert_eq!((members("bad"), members("good")), (1, 2));
}

#[tokio::test]
async fn a_group_stops_at_the_hard_cap_and_still_refuses_nobody() {
    let srv = test_server(true);
    let organizer = guest(&srv.app, 0).await;
    let (group, code) = create_group(&srv.app, &organizer).await;
    {
        let conn = srv.state.db.lock().unwrap();
        conn.execute_batch(&format!(
            "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 98)
             INSERT INTO account (apple_sub, created_at_epoch) SELECT 'filler' || i, 0 FROM n;
             INSERT INTO membership (account_id, group_id, joined_at_epoch, display_name,
                                     member_handle)
             SELECT id, '{group}', 0, 'F', apple_sub FROM account WHERE apple_sub LIKE 'filler%';"
        ))
        .unwrap();
    }
    let hundredth = guest(&srv.app, 1).await;
    assert_eq!(
        join(&srv.app, &hundredth, &code, "A").await["status"],
        "member"
    );
    let next = guest(&srv.app, 2).await;
    assert_eq!(join(&srv.app, &next, &code, "B").await["status"], "waiting");
    let (_, invite) = open_invite(&srv.app, &code).await;
    assert_eq!(invite["full"], json!(true));
    assert_eq!(invite["member_count"], json!(100));
}

// --- counts and stats ------------------------------------------------------

#[tokio::test]
async fn counts_take_a_fixed_list_and_store_only_totals() {
    let srv = common::test_server_with_clock(true, NOW);
    let count = |body: Value| post(&srv.app, "/v1/count", None, body);
    for event in ["start", "first_log", "day7", "day30", "day75", "start"] {
        let (status, _) = count(json!({ "event": event })).await;
        assert_eq!(status, StatusCode::NO_CONTENT, "{event}");
    }
    for (seconds, bucket) in [
        (json!(0), "day1_le5"),
        (json!(5), "day1_le5"),
        (json!(5.01), "day1_le10"),
        (json!(10), "day1_le10"),
        (json!(20), "day1_le20"),
        (json!(60), "day1_le60"),
        (json!(61), "day1_gt60"),
        (json!(1e300), "day1_gt60"),
    ] {
        let before = counted(&srv, bucket);
        let (status, _) = count(json!({ "event": "day1", "seconds": seconds })).await;
        assert_eq!(status, StatusCode::NO_CONTENT, "{seconds}");
        assert_eq!(counted(&srv, bucket), before + 1, "{seconds} -> {bucket}");
    }
    let rows = scalar(&srv, "SELECT SUM(n) FROM daily_count");
    for bad in [
        json!({ "event": "day1" }),
        json!({ "event": "day1", "seconds": -1 }),
        json!({ "event": "day1_le5" }),
        // Only the server counts these.
        json!({ "event": "link_open" }),
        json!({ "event": "join" }),
        json!({ "event": "sam@example.test" }),
        json!({ "event": "" }),
    ] {
        let (status, _) = count(bad.clone()).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{bad}");
    }
    assert_eq!(scalar(&srv, "SELECT SUM(n) FROM daily_count"), rows);
    assert_eq!(counted(&srv, "start"), 2);
    let conn = srv.state.db.lock().unwrap();
    let day: String = conn
        .query_row("SELECT DISTINCT day FROM daily_count", [], |r| r.get(0))
        .unwrap();
    assert_eq!(day, "2027-01-15");
}

#[test]
fn stats_report_reads_without_writing() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("stats.sqlite");
    let path = path.to_str().unwrap();
    let conn = db::open(path).unwrap();
    // Two accounts first logging on Monday 2026-06-01: one kept going to day
    // 30, the other stopped on day 6 and had filled in the past on day one.
    // A third began a few days before the report and can't have reached day 7.
    conn.execute_batch(
        "INSERT INTO daily_count VALUES
             ('2026-06-01', 'link_open', 10), ('2026-06-07', 'link_open', 10),
             ('2026-06-08', 'link_open', 20), ('2026-06-02', 'join', 8),
             ('2026-06-02', 'first_log', 6), ('2026-06-08', 'day7', 3),
             ('2026-06-02', 'day1_le5', 3), ('2026-06-02', 'day1_gt60', 1);
         INSERT INTO account (id, apple_sub, created_at_epoch)
             VALUES (1, 'a', 0), (2, 'b', 0), (3, 'c', 0), (4, 'never logged', 0);",
    )
    .unwrap();
    let day = |date: &str| at(date, 12, 0).epoch_secs;
    for (n, (account, date, kind)) in [
        (1, "2026-06-01", "water_add"),
        (1, "2026-06-30", "water_add"),
        (2, "2026-06-01", "day_backfilled"),
        (2, "2026-06-06", "water_add"),
        // Changing a setting isn't keeping at it.
        (2, "2026-06-20", "goal_changed"),
        (3, "2026-07-01", "water_add"),
    ]
    .into_iter()
    .enumerate()
    {
        conn.execute(
            "INSERT INTO event VALUES (?1, ?2, ?3, 'd', 'c', ?4, -18000, NULL, ?5, '{}', 2)",
            rusqlite::params![account, format!("u{n}"), n as i64, day(date), kind],
        )
        .unwrap();
    }

    let reader = db::open_read_only(path).unwrap();
    assert!(
        reader.execute("DELETE FROM daily_count", []).is_err(),
        "the stats connection can't write"
    );
    let report = stats::report(&reader, day("2026-07-04")).unwrap();
    let row = |start: &str, nth: usize| -> Vec<String> {
        let line = report
            .lines()
            .filter(|l| l.starts_with(start))
            .nth(nth)
            .unwrap_or_else(|| panic!("no {start} #{nth} in:\n{report}"));
        line.split_whitespace().map(str::to_owned).collect()
    };
    let columns = ["20", "8", "0", "6", "0", "0", "0"];
    assert_eq!(row("2026-06-01", 0)[1..], columns, "\n{report}");
    assert_eq!(
        row("2026-06-08", 0)[1..],
        ["20", "0", "0", "0", "3", "0", "0"]
    );
    assert_eq!(row("all", 0)[1..], ["40", "8", "0", "6", "3", "0", "0"]);
    assert_eq!(row("joined", 0)[1..], ["8", "20%"]);
    assert_eq!(row("day 7", 0)[2..], ["3", "8%"]);
    assert_eq!(row("up to 5", 0)[3..], ["3", "75%"]);
    assert_eq!(row("longer", 0)[1..], ["1", "25%"]);
    assert_eq!(
        row("2026-06-01", 1)[1..],
        ["2", "1/2", "50%", "1/2", "50%", "0/0", "-"],
        "\n{report}"
    );
    assert_eq!(
        row("all", 1)[1..],
        ["3", "1/2", "50%", "1/2", "50%", "0/0", "-"]
    );
    assert!(report.contains("4 accounts in all"), "\n{report}");
}

// --- existing databases ----------------------------------------------------

#[tokio::test]
async fn a_database_from_before_the_web_app_opens_and_owes_nothing() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("server.sqlite");
    // The group tables as they were deployed, with a seven-person group whose
    // creator has left.
    rusqlite::Connection::open(&path)
        .unwrap()
        .execute_batch(
            "CREATE TABLE account (
                 id INTEGER PRIMARY KEY AUTOINCREMENT,
                 apple_sub TEXT NOT NULL UNIQUE,
                 email TEXT,
                 created_at_epoch INTEGER NOT NULL,
                 active_challenge_id TEXT,
                 next_server_seq INTEGER NOT NULL DEFAULT 1
             );
             CREATE TABLE groups (
                 id TEXT PRIMARY KEY,
                 name TEXT NOT NULL,
                 invite_code TEXT NOT NULL UNIQUE,
                 created_by_account INTEGER NOT NULL REFERENCES account(id),
                 created_at_epoch INTEGER NOT NULL
             );
             CREATE TABLE membership (
                 account_id INTEGER NOT NULL REFERENCES account(id),
                 group_id TEXT NOT NULL,
                 joined_at_epoch INTEGER NOT NULL,
                 display_name TEXT,
                 member_handle TEXT,
                 PRIMARY KEY (account_id, group_id)
             );
             INSERT INTO account (id, apple_sub, created_at_epoch)
                 VALUES (1, 'left', 0), (2, 'b', 0), (3, 'first', 0), (4, 'd', 0),
                        (5, 'e', 0), (6, 'f', 0), (7, 'g', 0), (8, 'h', 0);
             INSERT INTO groups VALUES ('g1', 'Old friends', 'ABCDEFGH', 1, 0);
             INSERT INTO membership
                 SELECT id, 'g1', CASE id WHEN 3 THEN 5 ELSE 10 + id END, 'P' || id, 'h' || id
                 FROM account WHERE id > 1;",
        )
        .unwrap();
    for _ in 0..2 {
        // Twice: the migration has to be repeatable.
        db::open(path.to_str().unwrap()).unwrap();
    }
    let srv = common::test_server_email_in_dir(
        true,
        Arc::new(|| NOW),
        Arc::new(RecordingSender::default()),
        dir,
    );
    let stripe = Arc::new(FakeCheckout::default());
    let app = build_router(srv.state.clone().with_group_pass(pass(&stripe, 1_900)));
    let newcomer = guest(&app, 1).await;
    let body = join(&app, &newcomer, "ABCDEFGH", "New").await;
    assert_eq!(body["status"], "member", "eighth member, no pass needed");

    let (status, session) = post(
        &app,
        "/v1/auth/apple",
        None,
        json!({ "identity_token": valid_token("first") }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let token = session["access_token"].as_str().unwrap();
    let (_, detail) = get(&app, "/v1/groups/g1", Some(token)).await;
    assert_eq!(
        detail["is_organizer"],
        json!(true),
        "the longest-standing member took over: {detail}"
    );
    assert_eq!(
        detail["pass"],
        json!({ "active": false, "needed": false, "waiting_count": 0 })
    );
    assert_eq!(detail["season"], Value::Null);
}

/// The defaults a bare `AppState` gives production if nothing is configured.
#[tokio::test]
async fn nothing_is_sold_or_opened_by_default() {
    let srv = test_server(true);
    let state: &AppState = &srv.state;
    let app = build_router(state.clone());
    let organizer = guest(&app, 0).await;
    let (group, _) = create_group(&app, &organizer).await;
    let uri = format!("/v1/groups/{group}/pass/checkout");
    let (status, body) = post(&app, &uri, Some(&organizer), Value::Null).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(body["error"], "pass_not_needed");
}

/// Evening in New York is already tomorrow in UTC. A friend who has started
/// but not logged anything must not look a day ahead of their own board.
#[tokio::test]
async fn a_friend_without_a_log_yet_is_on_their_own_day() {
    let evening = at("2026-07-04", 21, 0);
    let srv = common::test_server_with_clock(true, evening.epoch_secs + 600);
    let token = guest(&srv.app, 1).await;
    let (group, _) = create_group(&srv.app, &token).await;
    let client = new_client();
    client
        .store
        .create_challenge(challenge_cfg("2026-07-04", evening))
        .expect("start");
    sync(&srv.app, &token, &client.store).await;

    let (_, body) = get(&srv.app, &format!("/v1/groups/{group}"), Some(&token)).await;
    assert_eq!(body["members"][0]["day_index"], json!(1));
}

// --- limits ----------------------------------------------------------------

/// A sync body with `count` new water events for challenge `c`.
fn push(device: &str, prefix: &str, count: usize) -> Value {
    let events: Vec<Value> = (0..count)
        .map(|n| {
            json!({
                "uuid": format!("{prefix}-{n}"),
                "challenge_id": "c",
                "logged_at_epoch": NOW,
                "tz_offset_secs": 0,
                "effective_date": null,
                "kind": "water_add",
                "payload_json": r#"{"ml":250}"#,
                "schema_version": 2,
            })
        })
        .collect();
    json!({ "device_id": device, "last_server_seq": 0, "events": events, "config": {} })
}

fn config(challenge_id: &str, stamp: i64, active: bool, diet: &str) -> Value {
    json!({ "challenge": {
        "updated_at_epoch": stamp,
        "device_id": "d",
        "challenge": {
            "id": challenge_id,
            "created_at": { "epoch_secs": NOW, "tz_offset_secs": 0 },
            "ruleset": "flexible",
            "start_date": "2027-01-15",
            "length_days": 75,
            "day_cutoff_minutes": 240,
            "waking_start_minutes": 420,
            "waking_end_minutes": 1320,
            "initial_water_goal_ml": 3785,
            "diet_description": diet,
            "current_book": null,
            "active": active,
        },
    } })
}

/// Fills the only account up to `total` stored events.
fn fill_events(srv: &TestServer, total: i64, payload: &str) {
    let conn = srv.state.db.lock().unwrap();
    conn.execute(
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
         INSERT INTO event SELECT 1, 'fill-' || (a.next_server_seq + i), a.next_server_seq + i, 'x', 'c', ?2, 0, NULL,
                                  'water_add', ?3, 2
         FROM n, account a WHERE i <= ?1 - (SELECT COUNT(*) FROM event)",
        rusqlite::params![total, NOW, payload],
    )
    .unwrap();
    conn.execute(
        "UPDATE account SET next_server_seq = 1 + (SELECT MAX(server_seq) FROM event)",
        [],
    )
    .unwrap();
}

#[tokio::test]
async fn a_full_account_takes_no_more_events_but_still_syncs() {
    let s = EmailServer::new();
    let app = &s.srv.app;
    let token = guest(app, 1).await;
    let send = |body: Value| post(app, "/v1/sync", Some(&token), body);
    let stored = || scalar(&s.srv, "SELECT COUNT(*) FROM event");
    let mut first = push("phone", "a", 2);
    first["config"] = config("c", NOW, true, "");
    assert_eq!(send(first.clone()).await.0, StatusCode::OK);
    fill_events(&s.srv, 7_999, r#"{"ml":1}"#);

    // All or nothing, so the client knows exactly what is still its own.
    let (status, body) = send(push("phone", "b", 2)).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(body["error"], "too_many_events");
    assert_eq!(stored(), 7_999);
    assert_eq!(send(push("phone", "b", 1)).await.0, StatusCode::OK);
    assert_eq!(send(push("phone", "c", 1)).await.0, StatusCode::CONFLICT);

    // Full, and yet: repeats are acked, days arrive, settings can change.
    let (status, body) = send(first).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["acked_uuids"], json!(["a-0", "a-1"]));
    let mut pull = push("laptop", "", 0);
    pull["config"] = config("c", NOW + 1, true, "No sugar");
    let (status, body) = send(pull).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["events"].as_array().unwrap().len(), 500);
    assert_eq!(
        body["config"]["challenge"]["challenge"]["diet_description"],
        json!("No sugar")
    );

    // An account with an email holds more.
    let code = s.code("full@example.com").await;
    let (status, _) = s.attach(&token, "full@example.com", &code).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(send(push("phone", "c", 1)).await.0, StatusCode::OK);
    fill_events(&s.srv, 19_999, r#"{"ml":1}"#);
    assert_eq!(send(push("phone", "d", 1)).await.0, StatusCode::OK);
    let (status, body) = send(push("phone", "e", 1)).await;
    assert_eq!(
        (status, &body["error"]),
        (StatusCode::CONFLICT, &json!("too_many_events"))
    );
    assert_eq!(stored(), 20_000);
}

#[tokio::test]
async fn long_notes_and_endless_challenges_have_a_limit_too() {
    let srv = common::test_server_with_clock(true, NOW);
    let token = guest(&srv.app, 1).await;
    let send = |body: Value| post(&srv.app, "/v1/sync", Some(&token), body);
    let with = |config: Value| {
        let mut body = push("phone", "", 0);
        body["config"] = config;
        body
    };
    assert_eq!(
        send(with(config("c", NOW, true, ""))).await.0,
        StatusCode::OK
    );

    // Two million bytes of payload, in few events.
    fill_events(&srv, 499, &"x".repeat(4_000));
    assert_eq!(send(push("phone", "a", 1)).await.0, StatusCode::OK);
    fill_events(&srv, 501, &"x".repeat(4_000));
    let (status, body) = send(push("phone", "b", 1)).await;
    assert_eq!(
        (status, &body["error"]),
        (StatusCode::CONFLICT, &json!("too_many_events"))
    );

    for n in 1..20 {
        let (status, body) = send(with(config(&format!("old-{n}"), NOW, false, ""))).await;
        assert_eq!(status, StatusCode::OK, "{body}");
    }
    let (status, body) = send(with(config("one-more", NOW, false, ""))).await;
    assert_eq!(
        (status, &body["error"]),
        (StatusCode::CONFLICT, &json!("too_many_challenges"))
    );
    // The ones on file still change, and pulling still works.
    for body in [
        with(config("c", NOW + 1, true, "Vegan")),
        push("tablet", "", 0),
    ] {
        assert_eq!(send(body).await.0, StatusCode::OK);
    }
    let (status, _) = send(with(config("c", NOW + 2, true, &"x".repeat(33_000)))).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
}

/// Reading a group must not read every member's events every time, and what is
/// remembered must never be out of date.
#[tokio::test]
async fn a_members_day_is_remembered_until_something_changes() {
    let clock = Arc::new(AtomicI64::new(at("2026-07-04", 12, 0).epoch_secs));
    let srv = test_server_email(true, reads(&clock), Arc::new(RecordingSender::default()));
    let token = guest(&srv.app, 1).await;
    let (group, _) = create_group(&srv.app, &token).await;
    let me = || async {
        let (_, body) = get(&srv.app, &format!("/v1/groups/{group}"), Some(&token)).await;
        body["members"][0].clone()
    };
    assert_eq!(me().await["is_active"], json!(false));

    let client = new_client();
    client
        .store
        .create_challenge(challenge_cfg("2026-07-04", at("2026-07-04", 9, 0)))
        .expect("start");
    sync(&srv.app, &token, &client.store).await;
    let day = me().await;
    assert_eq!(day["day_index"], json!(1));
    assert_eq!(day["tasks"]["reading"], json!(false));

    // A new log shows at once.
    let read = |hour, minute| {
        client
            .store
            .log_reading("Book".into(), 10, at("2026-07-04", hour, minute), None)
            .expect("read")
    };
    read(11, 0);
    sync(&srv.app, &token, &client.store).await;
    assert_eq!(me().await["tasks"]["reading"], json!(true));

    // Nothing has changed as far as the account says, so nothing is read:
    // taking the events away underneath goes unnoticed.
    {
        let conn = srv.state.db.lock().unwrap();
        conn.execute_batch("CREATE TEMP TABLE aside AS SELECT * FROM event; DELETE FROM event;")
            .unwrap();
    }
    assert_eq!(me().await["tasks"]["reading"], json!(true), "remembered");
    {
        let conn = srv.state.db.lock().unwrap();
        conn.execute_batch("INSERT INTO event SELECT * FROM aside")
            .unwrap();
    }

    // The day turns at the cutoff, four in the morning where they are.
    clock.store(at("2026-07-05", 3, 59).epoch_secs + 59, Ordering::SeqCst);
    assert_eq!(me().await["day_index"], json!(1));
    clock.fetch_add(1, Ordering::SeqCst);
    let day = me().await;
    assert_eq!(day["day_index"], json!(2));
    assert_eq!(day["tasks"]["reading"], json!(false));

    // Closing the day early turns it one second after it was closed.
    let evening = at("2026-07-05", 21, 0);
    clock.store(evening.epoch_secs, Ordering::SeqCst);
    client
        .store
        .close_day("2026-07-05".into(), evening)
        .expect("close");
    sync(&srv.app, &token, &client.store).await;
    assert_eq!(me().await["day_index"], json!(2));
    clock.fetch_add(1, Ordering::SeqCst);
    assert_eq!(me().await["day_index"], json!(3));

    // A new cutoff counts from when it was set, also when read before then.
    let morning = at("2026-07-06", 9, 0);
    client.store.set_day_cutoff(0, morning).expect("cutoff");
    clock.store(morning.epoch_secs - 60, Ordering::SeqCst);
    sync(&srv.app, &token, &client.store).await;
    assert_eq!(me().await["day_index"], json!(3));
    clock.store(at("2026-07-06", 23, 59).epoch_secs, Ordering::SeqCst);
    assert_eq!(me().await["day_index"], json!(3));
    clock.fetch_add(60, Ordering::SeqCst);
    assert_eq!(me().await["day_index"], json!(4), "midnight now");
}

// --- one person, two accounts ----------------------------------------------

async fn absorb(app: &Router, token: &str, n: usize) -> (StatusCode, Value) {
    let key = format!("{n:0>43}");
    post(
        app,
        "/v1/account/absorb-guest",
        Some(token),
        json!({ "guest_key": key }),
    )
    .await
}

#[tokio::test]
async fn signing_in_takes_the_guests_places_along() {
    let p = PassServer::new();
    let app = &p.app;
    let (kept, old_guest) = (guest(app, 50).await, guest(app, 51).await);
    let friend = guest(app, 52).await;

    // A group the guest runs, with the kept account in it as well.
    let (both, both_code) = create_group(app, &old_guest).await;
    p.clock.fetch_add(10, Ordering::SeqCst);
    join(app, &friend, &both_code, "Friend").await;
    p.clock.fetch_add(10, Ordering::SeqCst);
    join(app, &kept, &both_code, "Kept").await;
    // Two groups only one of them is in.
    let (theirs, code) = create_group(app, &friend).await;
    join(app, &old_guest, &code, "Guest").await;
    let (mine, _) = create_group(app, &kept).await;
    // A nudge waiting for the guest.
    let (_, detail) = get(app, &format!("/v1/groups/{theirs}"), Some(&friend)).await;
    let handle = detail["members"][1]["member_handle"].clone();
    let nudge = json!({ "to_member_handle": handle });
    let uri = format!("/v1/groups/{theirs}/nudge");
    assert_eq!(
        post(app, &uri, Some(&friend), nudge).await.0,
        StatusCode::NO_CONTENT
    );
    // Days of the guest's own, which go with the account.
    let mut days = push("phone", "a", 3);
    days["config"] = config("c", NOW, true, "");
    post(app, "/v1/sync", Some(&old_guest), days).await;
    let accounts = scalar(&p.srv, "SELECT COUNT(*) FROM account");

    let (status, body) = absorb(app, &kept, 51).await;
    assert_eq!((status, body), (StatusCode::NO_CONTENT, Value::Null));

    // Once in each group: own name, the guest's better place and its role.
    assert_eq!(member_names(app, &friend, &both).await, ["Kept", "Friend"]);
    let (_, detail) = get(app, &format!("/v1/groups/{both}"), Some(&kept)).await;
    assert_eq!(detail["is_organizer"], json!(true));
    assert_eq!(member_names(app, &kept, &theirs).await, ["Org", "Guest"]);
    assert_eq!(member_names(app, &kept, &mine).await, ["Org"]);
    let (_, detail) = get(app, &format!("/v1/groups/{theirs}"), Some(&kept)).await;
    assert_eq!(detail["members"][1]["member_handle"], handle);
    assert_eq!(detail["is_organizer"], json!(false));
    let (_, nudges) = get(app, "/v1/nudges", Some(&kept)).await;
    assert_eq!(nudges["nudges"].as_array().unwrap().len(), 1);

    // The guest account is gone for good.
    let (status, _) = get(app, "/v1/groups", Some(&old_guest)).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(scalar(&p.srv, "SELECT COUNT(*) FROM account"), accounts - 1);
    assert_eq!(scalar(&p.srv, "SELECT COUNT(*) FROM event"), 0);
    // So a second try finds nothing, which the client takes for done.
    let (status, _) = absorb(app, &kept, 51).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn a_place_in_line_moves_along_too() {
    let p = PassServer::new();
    let app = &p.app;
    let mut tokens = Vec::new();
    for n in 0..12 {
        tokens.push(guest(app, n).await);
    }
    let names = |sql: &str| -> Vec<String> {
        let conn = p.srv.state.db.lock().unwrap();
        let mut stmt = conn.prepare(sql).unwrap();
        let rows = stmt.query_map([], |r| r.get(0)).unwrap();
        rows.map(Result::unwrap).collect()
    };
    let line = |group: &str| {
        names(&format!(
            "SELECT display_name FROM group_waiting WHERE group_id = '{group}' ORDER BY id"
        ))
    };
    /// Groups of twelve joiners: five in, the rest in line, in this order.
    async fn fill(app: &Router, tokens: &[String], order: &[usize]) -> String {
        let (group, code) = create_group(app, &tokens[order[0]]).await;
        for n in &order[1..] {
            join(app, &tokens[*n], &code, &format!("M{n}")).await;
        }
        group
    }
    // Guest 11 is kept, guest 10 is absorbed.
    let earlier = fill(app, &tokens, &[0, 1, 2, 3, 4, 10, 5, 11, 6]).await;
    let later = fill(app, &tokens, &[0, 1, 2, 3, 4, 11, 5, 10, 6]).await;
    let alone = fill(app, &tokens, &[0, 1, 2, 3, 4, 5, 10, 6]).await;
    let seated = fill(app, &tokens, &[0, 1, 2, 3, 10, 5, 11, 6]).await;
    let in_line = fill(app, &tokens, &[0, 1, 2, 3, 11, 5, 10, 6]).await;
    let both_in = fill(app, &tokens, &[0, 1, 2, 10, 11, 5, 6]).await;

    let (status, _) = absorb(app, &tokens[11], 10).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert_eq!(
        line(&earlier),
        ["M11", "M5", "M6"],
        "the better of two places"
    );
    assert_eq!(line(&later), ["M11", "M5", "M6"]);
    assert_eq!(line(&alone), ["M5", "M10", "M6"], "the place kept");
    // A seat beats a place in line, whichever of the two had it.
    assert_eq!(line(&seated), ["M5", "M6"]);
    assert_eq!(line(&in_line), ["M5", "M6"]);
    for group in [&seated, &in_line] {
        assert_eq!(
            member_names(app, &tokens[0], group).await,
            ["Org", "M1", "M2", "M3", "M11"]
        );
    }
    // Two seats became one, so the next in line is in.
    assert_eq!(
        member_names(app, &tokens[0], &both_in).await,
        ["Org", "M1", "M2", "M11", "M5"]
    );
    assert_eq!(line(&both_in), ["M6"]);
}

#[tokio::test]
async fn only_another_guest_can_be_absorbed() {
    let s = EmailServer::new();
    let app = &s.srv.app;
    let kept = guest(app, 1).await;
    let accounts = |s: &EmailServer| scalar(&s.srv, "SELECT COUNT(*) FROM account");

    let (status, _) = absorb(app, &kept, 2).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "a key nobody has used");
    let (status, body) = absorb(app, &kept, 1).await;
    assert_eq!(
        (status, &body["error"]),
        (StatusCode::CONFLICT, &json!("same_account"))
    );
    let owner = guest(app, 3).await;
    let code = s.code("owner@example.com").await;
    s.attach(&owner, "owner@example.com", &code).await;
    let (status, body) = absorb(app, &kept, 3).await;
    assert_eq!(
        (status, &body["error"]),
        (StatusCode::CONFLICT, &json!("not_a_guest"))
    );
    let key = json!({ "guest_key": format!("{:0>43}", 3) });
    let (status, _) = post(app, "/v1/account/absorb-guest", None, key).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(accounts(&s), 2);
}
