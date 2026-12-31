//! drome-server: accounts, sync, groups (docs/PHASE2.md "Server"). Axum +
//! rusqlite (WAL, single writer). Shared event/config wire types and their
//! validation come from `drome-core` (path dependency).

use std::collections::HashMap;
use std::hash::Hash;
use std::net::{IpAddr, Ipv6Addr};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use axum::extract::{DefaultBodyLimit, State};
use axum::middleware::from_fn_with_state;
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use rusqlite::Connection;
use serde_json::{json, Value};

pub mod auth;
pub mod counts;
pub mod db;
pub mod email;
pub mod entitlement;
pub mod error;
pub mod group_pass;
pub mod groups;
pub mod jwks;
mod presence;
pub mod seasons;
pub mod stats;
pub mod sync;

use crate::email::{EmailSender, LogSender};
use crate::error::ApiError;
use crate::group_pass::GroupPass;
use crate::jwks::AppleVerifier;
use crate::presence::PresenceCache;

/// Injected clock (seconds since epoch), swappable in tests.
pub type Clock = Arc<dyn Fn() -> i64 + Send + Sync>;

/// Simple per-token bucket (docs/PHASE2.md "Rate limiting").
#[derive(Debug, Clone, Copy)]
struct TokenBucket {
    tokens: f64,
    last_refill: i64,
}

const BUCKET_CAPACITY: f64 = 120.0;
const BUCKET_REFILL_PER_SEC: f64 = 4.0;
/// Above this many live buckets, sweep the idle ones on insert so the map can
/// never grow without bound (token rotation would otherwise leak an entry per
/// mint). A bucket idle long enough to have fully refilled is indistinguishable
/// from a fresh one, so dropping it changes no rate-limit outcome.
const BUCKET_SWEEP_THRESHOLD: usize = 4_096;
/// Shortest idle time before a bucket may be evicted. Buckets that take longer
/// than this to refill are kept until they have (see `consume_token`).
const BUCKET_IDLE_TTL_SECS: i64 = 120;

/// Anonymous auth surface (`/v1/auth/*`) is throttled per client IP — it has no
/// bearer token yet, and each call does real work (RSA verify / DB lookup).
const AUTH_IP_BUCKET_CAPACITY: f64 = 120.0;
const AUTH_IP_REFILL_PER_SEC: f64 = 4.0;

/// Public reads (invite page, web config), per IP. Generous: a whole classroom
/// opens the same link at once from one address.
const PUBLIC_IP_BUCKET_CAPACITY: f64 = 240.0;
const PUBLIC_IP_REFILL_PER_SEC: f64 = 4.0;

/// `POST /v1/count`, per IP. Each person sends a handful in their first minute.
const COUNT_IP_BUCKET_CAPACITY: f64 = 300.0;
const COUNT_IP_REFILL_PER_SEC: f64 = 2.0;

/// NEW guest accounts, per IP: enough for the largest group (`MAX_MEMBERS`) to
/// sign up together from one room, then one more every half minute. Anyone
/// turned away is already on Day 1 locally and can try again later.
const GUEST_BUCKET_CAPACITY: f64 = 100.0;
const GUEST_REFILL_PER_SEC: f64 = 1.0 / 30.0;

const DEFAULT_PUBLIC_URL: &str = "https://drome.day";

/// Shared server state (Axum `State`; cheap to clone — everything is `Arc`).
#[derive(Clone)]
pub struct AppState {
    pub db: Arc<Mutex<Connection>>,
    pub verifier: Arc<dyn AppleVerifier>,
    /// Sends email OTP login codes. Defaults to `LogSender` (logs, never sends);
    /// `main` swaps in the Resend sender when `RESEND_API_KEY` is configured.
    pub email_sender: Arc<dyn EmailSender>,
    /// Operator address emailed when a new account is created (docs/specs.md
    /// "Accounts"). `None` disables the notification; `main` defaults it to
    /// jacob@stephens.page (env `DROME_SIGNUP_NOTIFY_TO`, empty = off).
    signup_notify_to: Option<String>,
    pub beta_all_entitled: bool,
    /// Direct socket peer allowed to supply the Apache client address.
    trusted_proxy_ip: Option<IpAddr>,
    /// Local-dev auth affordance (`POST /v1/auth/dev`). OFF by default so a
    /// default (production) configuration can never mint synthetic sessions;
    /// `main` only flips it on when `DROME_DEV_AUTH=1`. When false the route is
    /// not even mounted (docs/PHASE2.md "Local dev auth (never production)").
    dev_auth: bool,
    /// Drops `Secure` from the guest cookie so it works over plain http on a
    /// local machine. `main` sets it only when `DROME_INSECURE_COOKIES=1`;
    /// never in production.
    pub(crate) insecure_cookies: bool,
    pub(crate) group_pass: GroupPass,
    /// Where the web app lives, without a trailing slash.
    pub(crate) public_url: String,
    open_seasons: Vec<&'static str>,
    pub(crate) presence: Arc<PresenceCache>,
    clock: Clock,
    buckets: Arc<Mutex<HashMap<String, TokenBucket>>>,
    /// Separate namespace so anonymous-auth throttling never interacts with the
    /// per-token buckets (an IP flood can't evict a real user's bucket).
    auth_ip_buckets: IpBuckets,
    guest_ip_buckets: IpBuckets,
    public_ip_buckets: IpBuckets,
    count_ip_buckets: IpBuckets,
}

/// Addresses live here only, in memory, for as long as a bucket is in use.
type IpBuckets = Arc<Mutex<HashMap<Option<IpAddr>, TokenBucket>>>;

impl AppState {
    pub fn new(
        conn: Connection,
        verifier: Arc<dyn AppleVerifier>,
        beta_all_entitled: bool,
    ) -> Self {
        Self {
            db: Arc::new(Mutex::new(conn)),
            verifier,
            email_sender: Arc::new(LogSender),
            signup_notify_to: None,
            beta_all_entitled,
            trusted_proxy_ip: None,
            dev_auth: false,
            insecure_cookies: false,
            group_pass: GroupPass::off(),
            public_url: DEFAULT_PUBLIC_URL.to_owned(),
            open_seasons: Vec::new(),
            presence: Arc::default(),
            clock: Arc::new(system_now),
            buckets: Arc::default(),
            auth_ip_buckets: Arc::default(),
            guest_ip_buckets: Arc::default(),
            public_ip_buckets: Arc::default(),
            count_ip_buckets: Arc::default(),
        }
    }

    /// Overrides the clock (tests only).
    pub fn with_clock(mut self, clock: Clock) -> Self {
        self.clock = clock;
        self
    }

    pub fn with_trusted_proxy_ip(mut self, ip: Option<IpAddr>) -> Self {
        self.trusted_proxy_ip = ip.map(|ip| ip.to_canonical());
        self
    }

    /// Sets the email OTP sender (`main` injects Resend; tests inject a recorder).
    pub fn with_email_sender(mut self, sender: Arc<dyn EmailSender>) -> Self {
        self.email_sender = sender;
        self
    }

    /// Sets the operator address notified on new-account creation. An empty /
    /// whitespace-only value disables the notification (stored as `None`).
    pub fn with_signup_notify_to(mut self, to: Option<String>) -> Self {
        self.signup_notify_to = to.filter(|s| !s.trim().is_empty());
        self
    }

    /// Best-effort operator notification that a new account was created. Called
    /// by the auth handlers AFTER the session is issued and the DB lock dropped,
    /// so a slow or failing email never delays or breaks someone's sign-in — a
    /// delivery error is logged, not propagated (docs/specs.md "Accounts").
    pub fn notify_signup(&self, new_account_email: Option<&str>) {
        let Some(to) = self.signup_notify_to.as_deref() else {
            return;
        };
        if let Err(e) = self
            .email_sender
            .send_signup_notification(to, new_account_email)
        {
            eprintln!("[signup-notify] failed to email {to}: {e:?}");
        }
    }

    /// Enables the local-dev auth affordance (`POST /v1/auth/dev`). OFF by
    /// default; `main` turns it on ONLY when `DROME_DEV_AUTH=1`, and logs a loud
    /// startup warning. Never enable it in production — it mints real sessions
    /// for synthetic accounts with no Sign-in-with-Apple proof (docs/PHASE2.md
    /// "Local dev auth (never production)").
    pub fn with_dev_auth(mut self, enabled: bool) -> Self {
        self.dev_auth = enabled;
        self
    }

    /// Lets the guest cookie travel over plain http. Local testing only; never
    /// in production, where it would expose the key that opens an account.
    pub fn with_insecure_cookies(mut self, enabled: bool) -> Self {
        self.insecure_cookies = enabled;
        self
    }

    pub fn with_group_pass(mut self, group_pass: GroupPass) -> Self {
        self.group_pass = group_pass;
        self
    }

    /// Base URL for links back into the web app. Blank keeps the default.
    pub fn with_public_url(mut self, url: &str) -> Self {
        let url = url.trim().trim_end_matches('/');
        if !url.is_empty() {
            self.public_url = url.to_owned();
        }
        self
    }

    pub fn with_open_seasons(mut self, seasons: Vec<&'static str>) -> Self {
        self.open_seasons = seasons;
        self
    }

    pub(crate) fn season_is_open(&self, id: &str) -> bool {
        self.open_seasons.contains(&id)
    }

    pub fn now_epoch(&self) -> i64 {
        (self.clock)()
    }

    /// Beta: everyone entitled when `BETA_ALL_ENTITLED`. Otherwise the
    /// entitlement table decides (populated by the RevenueCat webhook later).
    pub fn is_entitled(&self, account_id: i64) -> Result<bool, ApiError> {
        if self.beta_all_entitled {
            return Ok(true);
        }
        let conn = self.db.lock().map_err(|_| ApiError::internal("db lock"))?;
        let active: Option<bool> = conn
            .query_row(
                "SELECT active FROM entitlement WHERE account_id = ?1",
                rusqlite::params![account_id],
                |r| r.get(0),
            )
            .ok();
        Ok(active.unwrap_or(false))
    }

    /// Consumes one token from the caller's per-token bucket; 429 when empty.
    pub fn check_rate_limit(&self, token: &str) -> Result<(), ApiError> {
        let key = auth::hash_token(token);
        consume_token(
            &self.buckets,
            key,
            self.now_epoch(),
            BUCKET_CAPACITY,
            BUCKET_REFILL_PER_SEC,
            "per-token rate limit exceeded",
        )
    }

    /// Consumes one token from `ip`'s anonymous-auth bucket; 429 when empty.
    /// Requests without socket metadata share a bucket.
    pub fn check_auth_ip_rate_limit(&self, ip: Option<IpAddr>) -> Result<(), ApiError> {
        consume_token(
            &self.auth_ip_buckets,
            ip,
            self.now_epoch(),
            AUTH_IP_BUCKET_CAPACITY,
            AUTH_IP_REFILL_PER_SEC,
            "auth rate limit exceeded",
        )
    }

    /// Charged only when a guest account is about to be created.
    pub(crate) fn check_guest_creation_rate_limit(
        &self,
        ip: Option<IpAddr>,
    ) -> Result<(), ApiError> {
        consume_token(
            &self.guest_ip_buckets,
            ip.map(network_of),
            self.now_epoch(),
            GUEST_BUCKET_CAPACITY,
            GUEST_REFILL_PER_SEC,
            "too many new accounts from this network — try again in a few minutes",
        )
    }

    pub(crate) fn check_public_ip_rate_limit(&self, ip: Option<IpAddr>) -> Result<(), ApiError> {
        consume_token(
            &self.public_ip_buckets,
            ip.map(network_of),
            self.now_epoch(),
            PUBLIC_IP_BUCKET_CAPACITY,
            PUBLIC_IP_REFILL_PER_SEC,
            "rate limit exceeded",
        )
    }

    pub(crate) fn check_count_ip_rate_limit(&self, ip: Option<IpAddr>) -> Result<(), ApiError> {
        consume_token(
            &self.count_ip_buckets,
            ip.map(network_of),
            self.now_epoch(),
            COUNT_IP_BUCKET_CAPACITY,
            COUNT_IP_REFILL_PER_SEC,
            "rate limit exceeded",
        )
    }
}

/// One IPv6 customer holds a whole /64, so a limit per address would be no
/// limit at all.
fn network_of(ip: IpAddr) -> IpAddr {
    match ip {
        IpAddr::V4(_) => ip,
        IpAddr::V6(v6) => Ipv6Addr::from(u128::from(v6) & !u128::from(u64::MAX)).into(),
    }
}

/// Shared token-bucket consume: refill by elapsed time, take one token, 429 if
/// empty. Sweeps buckets idle past the refill horizon once the map is large so
/// it stays bounded regardless of how many distinct keys are ever presented.
fn consume_token<K: Eq + Hash>(
    buckets: &Mutex<HashMap<K, TokenBucket>>,
    key: K,
    now: i64,
    capacity: f64,
    refill_per_sec: f64,
    too_many_msg: &'static str,
) -> Result<(), ApiError> {
    let mut buckets = buckets
        .lock()
        .map_err(|_| ApiError::internal("bucket lock"))?;
    if buckets.len() > BUCKET_SWEEP_THRESHOLD {
        let refill_secs = (capacity / refill_per_sec).ceil() as i64;
        let idle_ttl = BUCKET_IDLE_TTL_SECS.max(refill_secs);
        buckets.retain(|_, b| (now - b.last_refill).max(0) <= idle_ttl);
    }
    let bucket = buckets.entry(key).or_insert(TokenBucket {
        tokens: capacity,
        last_refill: now,
    });
    let elapsed = (now - bucket.last_refill).max(0) as f64;
    bucket.tokens = (bucket.tokens + elapsed * refill_per_sec).min(capacity);
    bucket.last_refill = now;
    if bucket.tokens >= 1.0 {
        bucket.tokens -= 1.0;
        Ok(())
    } else {
        Err(ApiError::too_many_requests(too_many_msg))
    }
}

fn system_now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// Builds the full `/v1` router (docs/PHASE2.md "Endpoints v1"). Auth and
/// entitlement are real middleware; group handlers are 501 stubs this stage.
pub fn build_router(state: AppState) -> Router {
    // Local-dev auth is opt-in; read it before `state` is moved into layers.
    let dev_auth_enabled = state.dev_auth;

    // Sync + groups: authed AND entitlement-gated.
    let gated = Router::new()
        .route("/v1/sync", post(sync::sync_handler))
        .route(
            "/v1/groups",
            post(groups::create_group).get(groups::list_groups),
        )
        .route("/v1/groups/join", post(groups::join_group))
        .route("/v1/groups/:id", get(groups::get_group))
        .route("/v1/groups/:id/leave", post(groups::leave_group))
        .route("/v1/groups/:id/nudge", post(groups::nudge))
        .route("/v1/groups/:id/pass/checkout", post(group_pass::checkout))
        .route("/v1/nudges", get(groups::get_nudges))
        // route_layer order: the LAST layer added is OUTERMOST, so auth runs
        // first (inserting the account), then entitlement reads it.
        .route_layer(from_fn_with_state(
            state.clone(),
            entitlement::require_entitlement,
        ))
        .route_layer(from_fn_with_state(state.clone(), auth::require_auth));

    // Authed but NOT entitlement-gated: reading your own entitlement and
    // deleting your account must work even when a subscription has lapsed.
    let authed = Router::new()
        .route("/v1/entitlement", get(entitlement::get_entitlement))
        .route("/v1/account", delete(auth::delete_account))
        .route("/v1/account/link/code", post(auth::issue_account_link_code))
        .route("/v1/account/email", post(auth::attach_email))
        .route("/v1/account/absorb-guest", post(auth::absorb_guest))
        .route_layer(from_fn_with_state(state.clone(), auth::require_auth));

    // Anonymous token-minting endpoints: per-IP rate limited (they do real RSA
    // / DB work with no bearer token to key the per-token limiter on).
    let mut public_auth = Router::new()
        .route("/v1/auth/apple", post(auth::apple_auth))
        .route("/v1/auth/email/request", post(auth::email_request))
        .route("/v1/auth/email/verify", post(auth::email_verify))
        .route("/v1/auth/refresh", post(auth::refresh))
        .route("/v1/auth/guest", post(auth::guest_auth))
        .route("/v1/auth/guest/recover", post(auth::guest_recover))
        .route("/v1/auth/guest/forget", post(auth::guest_forget));
    let public_link = Router::new()
        .route("/v1/account/link", post(auth::attach_account_link))
        .route_layer(from_fn_with_state(
            state.clone(),
            auth::public_auth_rate_limit,
        ));
    // `/v1/auth/dev` is mounted ONLY when DROME_DEV_AUTH=1. In a default
    // (production) configuration the route simply does not exist, so it is
    // unreachable (404) — not merely guarded inside the handler.
    if dev_auth_enabled {
        public_auth = public_auth.route("/v1/auth/dev", post(auth::dev_auth));
    }
    let public_auth = public_auth.route_layer(from_fn_with_state(
        state.clone(),
        auth::public_auth_rate_limit,
    ));

    // Drome in the browser, before anyone has an account (docs/WEB.md).
    let public_read = Router::new()
        .route("/v1/web/config", get(web_config))
        .route("/v1/invites", post(groups::invite))
        .route_layer(from_fn_with_state(
            state.clone(),
            auth::public_read_rate_limit,
        ));
    let public_count = Router::new()
        .route("/v1/count", post(counts::count))
        .route_layer(from_fn_with_state(state.clone(), auth::count_rate_limit));

    // Stripe authenticates with a signature. Without a signing secret nothing
    // could be verified, so the route doesn't exist.
    let mut stripe = Router::new();
    if state.group_pass.accepts_webhooks() {
        stripe = stripe
            .route("/v1/stripe/webhook", post(group_pass::webhook))
            .layer(DefaultBodyLimit::max(256 * 1024));
    }

    // /healthz is the uptime + deploy probe: never throttled, but it DOES touch
    // the DB so it reports real reachability.
    let public = Router::new().route("/healthz", get(healthz));

    public
        .merge(public_auth)
        .merge(public_link)
        .merge(public_read)
        .merge(public_count)
        .merge(stripe)
        .merge(authed)
        .merge(gated)
        .with_state(state)
}

/// `GET /v1/web/config` — what the web app needs to know before it can offer
/// groups, the pass or a season.
async fn web_config(State(state): State<AppState>) -> Json<Value> {
    let seasons: Vec<Value> = seasons::SEASONS
        .iter()
        .map(|s| {
            json!({
                "id": s.id,
                "name": s.name,
                "start_date": s.start_date,
                "length_days": s.length_days,
                "open": state.season_is_open(s.id),
            })
        })
        .collect();
    Json(json!({
        "group_pass": {
            "enabled": state.group_pass.enabled(),
            "price_cents": state.group_pass.price_cents,
            "currency": group_pass::CURRENCY,
            "free_members": group_pass::FREE_MEMBERS,
            "max_members": group_pass::MAX_MEMBERS,
        },
        "seasons": seasons,
    }))
}

/// Liveness for the uptime check + deploy gate (docs/PHASE2.md). Actually
/// touches the DB (a static 200 would greenlight a deploy and stay green
/// through a real DB outage — poisoned mutex, wedged WAL, full disk).
async fn healthz(State(state): State<AppState>) -> Result<&'static str, ApiError> {
    let conn = state
        .db
        .lock()
        .map_err(|_| ApiError::service_unavailable("db lock poisoned"))?;
    conn.query_row("SELECT 1", [], |r| r.get::<_, i64>(0))
        .map_err(|_| ApiError::service_unavailable("db unreachable"))?;
    Ok("ok")
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The rate-limit bucket map is bounded: once it crosses the sweep
    /// threshold, buckets idle past the refill horizon are evicted on the next
    /// insert (docs/PHASE2.md rate limiting; a fully-refilled bucket is
    /// indistinguishable from a fresh one, so dropping it changes no outcome).
    /// Without this, token rotation would leak one entry per mint forever.
    #[test]
    fn idle_buckets_are_swept_so_the_map_stays_bounded() {
        let buckets = Mutex::new(HashMap::new());
        // Fill just past the sweep threshold, all stamped at t=0 (idle).
        for i in 0..=BUCKET_SWEEP_THRESHOLD {
            consume_token(
                &buckets,
                format!("key-{i}"),
                0,
                BUCKET_CAPACITY,
                BUCKET_REFILL_PER_SEC,
                "x",
            )
            .expect("first hit always has tokens");
        }
        let before = buckets.lock().unwrap().len();
        assert!(before > BUCKET_SWEEP_THRESHOLD);

        // A fresh key past the idle TTL triggers a sweep of the stale buckets.
        consume_token(
            &buckets,
            "fresh".to_owned(),
            BUCKET_IDLE_TTL_SECS + 1,
            BUCKET_CAPACITY,
            BUCKET_REFILL_PER_SEC,
            "x",
        )
        .expect("fresh key has tokens");
        let after = buckets.lock().unwrap().len();
        assert!(
            after < BUCKET_SWEEP_THRESHOLD,
            "idle buckets must be evicted (was {before}, now {after})"
        );
    }

    /// A slow bucket (guest creation refills over most of an hour) must survive
    /// the sweep until it has refilled, or flooding the map would reset it.
    #[test]
    fn the_sweep_keeps_buckets_that_have_not_refilled() {
        let buckets = Mutex::new(HashMap::new());
        let take = |key: String, now| consume_token(&buckets, key, now, 1.0, 1.0 / 1_000.0, "x");
        take("spent".into(), 0).expect("first is free");
        for i in 0..=BUCKET_SWEEP_THRESHOLD {
            take(format!("key-{i}"), 500).expect("fresh key");
        }
        assert!(take("spent".into(), 501).is_err(), "still empty");
        assert!(take("spent".into(), 2_000).is_ok(), "refilled");
    }

    #[test]
    fn ipv6_limits_apply_to_the_whole_subnet() {
        let ip = |s: &str| s.parse::<IpAddr>().unwrap();
        assert_eq!(network_of(ip("192.0.2.7")), ip("192.0.2.7"));
        assert_eq!(
            network_of(ip("2001:db8:1:2:aaaa::1")),
            network_of(ip("2001:db8:1:2:bbbb::9"))
        );
        assert_ne!(
            network_of(ip("2001:db8:1:2::1")),
            network_of(ip("2001:db8:1:3::1"))
        );
    }
}
