//! The group pass (docs/WEB.md "Group pass"): one payment by the organizer
//! lets a group grow past its free seats, for good.
//!
//! Two promises shape this file. Past the limit people wait, and are let in the
//! moment there is a seat; only an app that can't show waiting is told the group
//! is full. And a pass, once paid, is never taken back by the server, whatever
//! happens to the payment later.
//!
//! Stripe learns the group's random id and nothing else: no names, no emails,
//! no account ids. Keys, signatures and payloads are never logged.

use std::sync::Arc;
use std::time::Duration;

use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::{Extension, Json};
use hmac::{Hmac, Mac};
use rusqlite::{params, Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::Sha256;

use crate::auth::Account;
use crate::error::ApiError;
use crate::groups;
use crate::AppState;

/// Seats a group has without a pass.
pub const FREE_MEMBERS: i64 = 5;
/// Seats a group can ever have. The group view projects every member, so this
/// holds with and without a pass.
pub const MAX_MEMBERS: i64 = 100;
pub const DEFAULT_PRICE_CENTS: i64 = 1_900;
pub const CURRENCY: &str = "usd";

/// Marks our checkouts, in case the Stripe account sells other things too.
const PRODUCT: &str = "drome_group_pass";
/// How far a webhook's timestamp may be from our clock.
const SIGNATURE_TOLERANCE_SECS: i64 = 5 * 60;
/// Two taps at once open the same Stripe page (see `checkout`).
const CHECKOUT_WINDOW_SECS: i64 = 10 * 60;
/// Stripe wants at least 30 minutes.
const CHECKOUT_LIFETIME_SECS: i64 = 60 * 60;

/// Everything the pass needs from the environment. No `Debug`: it holds a
/// signing secret.
#[derive(Clone)]
pub struct GroupPass {
    checkout: Option<Arc<dyn CheckoutProvider>>,
    webhook_secret: Option<String>,
    pub price_cents: i64,
}

impl GroupPass {
    /// No pass: groups have no limit but `MAX_MEMBERS`.
    pub fn off() -> Self {
        Self {
            checkout: None,
            webhook_secret: None,
            price_cents: DEFAULT_PRICE_CENTS,
        }
    }

    /// The pass is on when `checkout` is present. The webhook keeps working
    /// without it, so switching the pass off never strands a payment that was
    /// already under way.
    pub fn new(
        checkout: Option<Arc<dyn CheckoutProvider>>,
        webhook_secret: Option<String>,
        price_cents: i64,
    ) -> Self {
        Self {
            // Selling without being able to hear about the payment would take
            // money and give nothing.
            checkout: checkout.filter(|_| webhook_secret.is_some()),
            webhook_secret,
            price_cents,
        }
    }

    pub fn enabled(&self) -> bool {
        self.checkout.is_some()
    }

    pub(crate) fn accepts_webhooks(&self) -> bool {
        self.webhook_secret.is_some()
    }

    /// Seats in a group, given whether it was created under the pass and
    /// whether it has been paid for.
    pub(crate) fn seats(&self, pass_required: bool, paid: bool) -> i64 {
        if self.needed(pass_required, paid) {
            FREE_MEMBERS
        } else {
            MAX_MEMBERS
        }
    }

    /// True for a group that has to pay to go past the free seats.
    pub(crate) fn needed(&self, pass_required: bool, paid: bool) -> bool {
        self.enabled() && pass_required && !paid
    }
}

// --- Stripe ----------------------------------------------------------------

/// What to sell and where to send the organizer afterwards.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CheckoutRequest {
    pub group_id: String,
    pub amount_cents: i64,
    pub currency: &'static str,
    pub success_url: String,
    pub cancel_url: String,
    pub expires_at_epoch: i64,
    pub idempotency_key: String,
}

impl CheckoutRequest {
    /// Stripe's form fields. `price_data` is inline, so nothing has to be set
    /// up in the dashboard.
    pub fn form(&self) -> Vec<(&'static str, String)> {
        vec![
            ("mode", "payment".to_owned()),
            ("client_reference_id", self.group_id.clone()),
            ("metadata[product]", PRODUCT.to_owned()),
            ("metadata[group_id]", self.group_id.clone()),
            ("line_items[0][quantity]", "1".to_owned()),
            (
                "line_items[0][price_data][currency]",
                self.currency.to_owned(),
            ),
            (
                "line_items[0][price_data][unit_amount]",
                self.amount_cents.to_string(),
            ),
            (
                "line_items[0][price_data][product_data][name]",
                "Drome group pass".to_owned(),
            ),
            ("success_url", self.success_url.clone()),
            ("cancel_url", self.cancel_url.clone()),
            ("expires_at", self.expires_at_epoch.to_string()),
        ]
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct CheckoutSession {
    pub id: String,
    pub url: String,
}

/// Opens a Checkout page. A trait so tests never reach Stripe.
pub trait CheckoutProvider: Send + Sync {
    fn create(&self, req: &CheckoutRequest) -> Result<CheckoutSession, ApiError>;
}

pub struct StripeCheckout {
    secret_key: String,
    agent: ureq::Agent,
}

impl StripeCheckout {
    pub fn new(secret_key: String) -> Self {
        Self {
            secret_key,
            agent: ureq::AgentBuilder::new()
                .timeout(Duration::from_secs(20))
                .build(),
        }
    }
}

impl CheckoutProvider for StripeCheckout {
    fn create(&self, req: &CheckoutRequest) -> Result<CheckoutSession, ApiError> {
        let form = req.form();
        let fields: Vec<(&str, &str)> = form.iter().map(|(k, v)| (*k, v.as_str())).collect();
        let failed = || ApiError::bad_gateway("couldn't open the payment page — try again");
        let response = self
            .agent
            .post("https://api.stripe.com/v1/checkout/sessions")
            .set("Authorization", &format!("Bearer {}", self.secret_key))
            .set("Stripe-Version", "2024-06-20")
            .set("Idempotency-Key", &req.idempotency_key)
            .send_form(&fields)
            .map_err(|err| {
                // The status alone says whether to look at the key or at Stripe.
                match err {
                    ureq::Error::Status(status, _) => {
                        eprintln!("[group-pass] Stripe refused a checkout: HTTP {status}")
                    }
                    ureq::Error::Transport(_) => eprintln!("[group-pass] Stripe unreachable"),
                }
                failed()
            })?;
        response
            .into_json::<CheckoutSession>()
            .map_err(|_| failed())
    }
}

// ---------------------------------------------------------------------------
// POST /v1/groups/:id/pass/checkout  — organizer only
// ---------------------------------------------------------------------------

pub async fn checkout(
    State(state): State<AppState>,
    Extension(account): Extension<Account>,
    Path(group_id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let now = state.now_epoch();
    let earlier_pages: i64 = {
        let conn = state.db.lock().map_err(|_| ApiError::internal("db lock"))?;
        // Not a member: the same 404 as a group that doesn't exist.
        groups::require_membership(&conn, account.id, &group_id)?;
        let (organizer, pass_required, paid): (i64, bool, bool) = conn
            .query_row(
                "SELECT created_by_account, pass_required, pass_paid_at_epoch IS NOT NULL
                 FROM groups WHERE id = ?1",
                params![group_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .map_err(ApiError::internal)?;
        if organizer != account.id {
            return Err(ApiError::new(
                StatusCode::FORBIDDEN,
                "not_organizer",
                "only the group's organizer can buy the pass",
            ));
        }
        if paid {
            return Err(ApiError::new(
                StatusCode::CONFLICT,
                "pass_already_active",
                "this group already has its pass",
            ));
        }
        if !state.group_pass.needed(pass_required, paid) {
            return Err(ApiError::new(
                StatusCode::CONFLICT,
                "pass_not_needed",
                "this group doesn't need a pass",
            ));
        }
        if let Some(url) = open_page(&conn, &group_id, now)? {
            return Ok(Json(json!({ "url": url })));
        }
        conn.query_row(
            "SELECT COUNT(*) FROM group_pass_checkout WHERE group_id = ?1",
            params![group_id],
            |r| r.get(0),
        )
        .map_err(ApiError::internal)?
    }; // Lock dropped before the call to Stripe.
    let Some(provider) = state.group_pass.checkout.clone() else {
        return Err(ApiError::internal("pass needed without a provider"));
    };

    let window = now.div_euclid(CHECKOUT_WINDOW_SECS);
    let amount_cents = state.group_pass.price_cents;
    let back = |result: &str| format!("{}/app/#group={group_id}&pass={result}", state.public_url);
    let req = CheckoutRequest {
        amount_cents,
        currency: CURRENCY,
        success_url: back("ok"),
        cancel_url: back("cancel"),
        // Stripe compares the whole request under an idempotency key, so every
        // field has to be the same for the whole window.
        expires_at_epoch: (window + 1) * CHECKOUT_WINDOW_SECS + CHECKOUT_LIFETIME_SECS,
        // The count tells a new page from one that has since become useless.
        idempotency_key: format!(
            "drome-group-pass-{group_id}-{amount_cents}-{window}-{earlier_pages}"
        ),
        group_id,
    };
    let (req, session) = tokio::task::spawn_blocking(move || {
        let session = provider.create(&req);
        (req, session)
    })
    .await
    .map_err(ApiError::internal)?;
    let session = session?;
    if !session.url.starts_with("https://") {
        return Err(ApiError::bad_gateway(
            "couldn't open the payment page — try again",
        ));
    }

    let conn = state.db.lock().map_err(|_| ApiError::internal("db lock"))?;
    conn.execute(
        "INSERT OR IGNORE INTO group_pass_checkout
             (session_id, group_id, amount_cents, currency, created_at_epoch, url,
              expires_at_epoch)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![
            session.id,
            req.group_id,
            req.amount_cents,
            req.currency,
            now,
            session.url,
            req.expires_at_epoch
        ],
    )
    .map_err(ApiError::internal)?;
    // Another tap may have been first after all. Everyone gets that page.
    let url = open_page(&conn, &req.group_id, now)?.unwrap_or(session.url);
    Ok(Json(json!({ "url": url })))
}

/// The page already open for this group, if any. Handing out that one instead
/// of a second is what keeps a group from being paid for twice: Stripe takes
/// one payment per page, and shows a page that was just paid as done.
fn open_page(conn: &Connection, group_id: &str, now: i64) -> Result<Option<String>, ApiError> {
    conn.query_row(
        "SELECT url FROM group_pass_checkout
         WHERE group_id = ?1 AND expires_at_epoch > ?2
         ORDER BY rowid LIMIT 1",
        params![group_id, now],
        |r| r.get(0),
    )
    .optional()
    .map_err(ApiError::internal)
}

// ---------------------------------------------------------------------------
// POST /v1/stripe/webhook
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
struct StripeEvent {
    id: String,
    #[serde(rename = "type")]
    kind: String,
    data: StripeEventData,
}

#[derive(Deserialize)]
struct StripeEventData {
    object: Value,
}

pub async fn webhook(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<Value>, ApiError> {
    let secret = state
        .group_pass
        .webhook_secret
        .as_deref()
        .ok_or_else(|| ApiError::not_found("not found"))?;
    let now = state.now_epoch();
    let signature = headers
        .get("stripe-signature")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if !signature_is_valid(signature, &body, secret, now) {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "bad_signature",
            "invalid webhook signature",
        ));
    }
    let event: StripeEvent = serde_json::from_slice(&body)
        .map_err(|_| ApiError::bad_request("malformed webhook event"))?;

    let mut conn = state.db.lock().map_err(|_| ApiError::internal("db lock"))?;
    let tx = conn.transaction().map_err(ApiError::internal)?;
    // Same transaction as the effect: a failure forgets the event too, and
    // Stripe's retry gets another go.
    let first_delivery = tx
        .execute(
            "INSERT OR IGNORE INTO stripe_event (event_id, received_at_epoch) VALUES (?1, ?2)",
            params![event.id, now],
        )
        .map_err(ApiError::internal)?
        == 1;
    if first_delivery {
        match event.kind.as_str() {
            // `completed` with a slow payment method arrives unpaid; the async
            // event follows when the money does.
            "checkout.session.completed" | "checkout.session.async_payment_succeeded" => {
                record_payment(&tx, &state.group_pass, &event, now)?
            }
            // The page can't be paid any more, so the next tap opens a new one.
            "checkout.session.async_payment_failed" | "checkout.session.expired" => {
                tx.execute(
                    "UPDATE group_pass_checkout SET expires_at_epoch = MIN(expires_at_epoch, ?1)
                     WHERE session_id = ?2",
                    params![now, event.data.object["id"].as_str()],
                )
                .map_err(ApiError::internal)?;
            }
            "charge.refunded" => record_refund(&tx, &event.data.object, now)?,
            _ => {}
        }
    }
    tx.commit().map_err(ApiError::internal)?;
    Ok(Json(json!({ "received": true })))
}

fn record_payment(
    conn: &Connection,
    pass: &GroupPass,
    event: &StripeEvent,
    now: i64,
) -> Result<(), ApiError> {
    let session = &event.data.object;
    let text = |v: &Value| v.as_str().map(str::to_owned);
    // Something else sold from the same Stripe account.
    if session["metadata"]["product"] != PRODUCT || session["payment_status"] != "paid" {
        return Ok(());
    }
    // From here on money has arrived for a pass. If it can't be matched, say so
    // (event id only) for the operator to sort out in Stripe. Answering 200 is
    // right: a retry would carry the same event.
    let unmatched = |why: &str| {
        eprintln!("[group-pass] payment not applied, {why}: {}", event.id);
        Ok(())
    };
    let (Some(session_id), Some(group_id)) =
        (text(&session["id"]), text(&session["metadata"]["group_id"]))
    else {
        return unmatched("missing ids");
    };
    if session["client_reference_id"] != group_id.as_str() {
        return unmatched("group ids disagree");
    }
    let opened: Option<(String, i64, String)> = conn
        .query_row(
            "SELECT group_id, amount_cents, currency FROM group_pass_checkout
             WHERE session_id = ?1",
            params![session_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()
        .map_err(ApiError::internal)?;
    // Not on file only if we stopped between opening the page and noting it.
    let (expected_group, amount_cents, currency) =
        opened.unwrap_or_else(|| (group_id.clone(), pass.price_cents, CURRENCY.to_owned()));
    if expected_group != group_id {
        return unmatched("checkout belongs to another group");
    }
    if session["amount_total"] != amount_cents || session["currency"] != currency.as_str() {
        return unmatched("unexpected amount");
    }

    let first_heard = conn
        .execute(
            "INSERT OR IGNORE INTO group_pass_payment
             (session_id, group_id, payment_intent, amount_cents, currency, paid_at_epoch)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                session_id,
                group_id,
                text(&session["payment_intent"]),
                amount_cents,
                currency,
                now
            ],
        )
        .map_err(ApiError::internal)?
        == 1;
    if !first_heard {
        // A second event about the same payment.
        return Ok(());
    }
    let activated = conn
        .execute(
            "UPDATE groups SET pass_paid_at_epoch = ?1
             WHERE id = ?2 AND pass_paid_at_epoch IS NULL",
            params![now, group_id],
        )
        .map_err(ApiError::internal)?;
    if activated == 0 {
        // The money bought nothing: the group had already paid, or was deleted
        // while someone was on the payment page.
        conn.execute(
            "UPDATE group_pass_payment SET needs_refund = 1 WHERE session_id = ?1",
            params![session_id],
        )
        .map_err(ApiError::internal)?;
        eprintln!(
            "[group-pass] REFUND NEEDED in Stripe, the group had already paid or is gone: {}",
            event.id
        );
        return Ok(());
    }
    groups::admit_waiting(conn, &group_id, pass)
}

/// Notes a refund and leaves the group alone: a running group never loses
/// people over money.
fn record_refund(conn: &Connection, charge: &Value, now: i64) -> Result<(), ApiError> {
    let Some(payment_intent) = charge["payment_intent"].as_str() else {
        return Ok(());
    };
    conn.execute(
        "UPDATE group_pass_payment
         SET refunded_at_epoch = COALESCE(refunded_at_epoch, ?1), refunded_cents = ?2
         WHERE payment_intent = ?3",
        params![now, charge["amount_refunded"].as_i64(), payment_intent],
    )
    .map_err(ApiError::internal)?;
    Ok(())
}

/// Checks a `Stripe-Signature` header: `t=<epoch>,v1=<hex>[,v1=<hex>...]`, each
/// `v1` an HMAC-SHA256 over `"<t>.<body>"`. Several `v1` appear while the
/// secret is being rolled; one good one is enough. `verify_slice` compares in
/// constant time.
fn signature_is_valid(header: &str, body: &[u8], secret: &str, now: i64) -> bool {
    let field = |wanted: &'static str| {
        header
            .split(',')
            .filter_map(|part| part.trim().split_once('='))
            .filter(move |(name, _)| *name == wanted)
            .map(|(_, value)| value)
    };
    let Some(timestamp) = field("t").next() else {
        return false;
    };
    let fresh = timestamp
        .parse::<i64>()
        .is_ok_and(|t| now.abs_diff(t) <= SIGNATURE_TOLERANCE_SECS as u64);
    if !fresh {
        return false;
    }
    let Ok(mut mac) = Hmac::<Sha256>::new_from_slice(secret.as_bytes()) else {
        return false;
    };
    mac.update(timestamp.as_bytes());
    mac.update(b".");
    mac.update(body);
    field("v1")
        .filter_map(from_hex)
        .any(|candidate| mac.clone().verify_slice(&candidate).is_ok())
}

/// The 32 bytes of a hex SHA-256 digest.
fn from_hex(text: &str) -> Option<Vec<u8>> {
    if text.len() != 64 || !text.is_ascii() {
        return None;
    }
    (0..text.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&text[i..i + 2], 16).ok())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    const SECRET: &str = "test-signing-secret";
    const NOW: i64 = 1_700_000_000;

    fn sign(body: &[u8], secret: &str, t: i64) -> String {
        let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).unwrap();
        mac.update(format!("{t}.").as_bytes());
        mac.update(body);
        mac.finalize()
            .into_bytes()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect()
    }

    #[test]
    fn signature_matches_a_known_vector() {
        // printf '1700000000.{"id":"evt_1"}' | openssl dgst -sha256 -hmac test-signing-secret
        let header =
            "t=1700000000,v1=96b3b8ed253b563be3916f332a8d422565216fb1fb9d56ed386df05d3cd395a4";
        assert!(signature_is_valid(
            header,
            br#"{"id":"evt_1"}"#,
            SECRET,
            NOW
        ));
    }

    #[test]
    fn signature_accepts_any_of_several_v1_and_ignores_other_schemes() {
        let body = b"payload";
        let good = sign(body, SECRET, NOW);
        let old = sign(body, "previous-secret", NOW);
        for header in [
            format!("t={NOW},v1={good}"),
            format!("t={NOW},v1={old},v1={good}"),
            format!("t={NOW}, v1={good}, v0={old}"),
        ] {
            assert!(signature_is_valid(&header, body, SECRET, NOW), "{header}");
        }
        for header in [
            String::new(),
            format!("v1={good}"),
            format!("t={NOW}"),
            format!("t={NOW},v0={good}"),
            format!("t={NOW},v1={old}"),
            format!("t={NOW},v1={}", &good[..62]),
            format!("t={NOW},v1=zz{}", &good[2..]),
            format!("t={NOW},v1=é{}", &good[2..]),
            format!("t={},v1={good}", NOW + 1),
            format!("t=soon,v1={good}"),
        ] {
            assert!(!signature_is_valid(&header, body, SECRET, NOW), "{header}");
        }
        assert!(!signature_is_valid(
            &format!("t={NOW},v1={good}"),
            b"payload!",
            SECRET,
            NOW
        ));
    }

    #[test]
    fn signature_expires_after_five_minutes_either_way() {
        let header = format!("t={NOW},v1={}", sign(b"x", SECRET, NOW));
        for (offset, ok) in [(300, true), (-300, true), (301, false), (-301, false)] {
            assert_eq!(
                signature_is_valid(&header, b"x", SECRET, NOW + offset),
                ok,
                "offset {offset}"
            );
        }
        let extreme = format!("t={},v1=00", i64::MIN);
        assert!(!signature_is_valid(&extreme, b"x", SECRET, NOW));
    }

    #[test]
    fn the_pass_is_off_without_a_webhook_secret() {
        struct Never;
        impl CheckoutProvider for Never {
            fn create(&self, _: &CheckoutRequest) -> Result<CheckoutSession, ApiError> {
                Err(ApiError::internal("unused"))
            }
        }
        let pass = GroupPass::new(Some(Arc::new(Never)), None, 1_900);
        assert!(!pass.enabled());
        assert_eq!(pass.seats(true, false), MAX_MEMBERS);
        let pass = GroupPass::new(Some(Arc::new(Never)), Some("s".into()), 1_900);
        assert!(pass.enabled());
        assert_eq!(pass.seats(true, false), FREE_MEMBERS);
        assert_eq!(pass.seats(true, true), MAX_MEMBERS);
        assert_eq!(pass.seats(false, false), MAX_MEMBERS);
    }
}
