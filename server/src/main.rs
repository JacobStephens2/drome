//! drome-server binary entrypoint. Runs embedded migrations at startup, then
//! serves the `/v1` API. Local dev: `cargo run -p drome-server` with a SQLite
//! file beside it (docs/PHASE2.md "Dev process").

use std::net::{IpAddr, SocketAddr};
use std::sync::Arc;

use drome_server::email::{EmailSender, LogSender, ResendSender};
use drome_server::group_pass::{CheckoutProvider, GroupPass, StripeCheckout, DEFAULT_PRICE_CENTS};
use drome_server::jwks::JwtAppleVerifier;
use drome_server::{build_router, db, groups, seasons, stats, AppState};

/// An environment variable, with unset and blank meaning the same thing: the
/// template on the host lists every name with nothing after the `=`.
fn env(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|v| v.trim().to_owned())
        .filter(|v| !v.is_empty())
}

/// The group pass, on only when all three variables say so (docs/WEB.md).
fn group_pass_from_env() -> GroupPass {
    let price_cents = match env("GROUP_PASS_CENTS").map(|v| v.parse::<i64>()) {
        None => DEFAULT_PRICE_CENTS,
        // Stripe's smallest charge in US dollars is 50 cents.
        Some(Ok(cents)) if (50..=100_000).contains(&cents) => cents,
        Some(_) => {
            eprintln!("GROUP_PASS_CENTS must be a whole number of cents from 50 to 100000");
            std::process::exit(1);
        }
    };
    let webhook_secret = env("STRIPE_WEBHOOK_SECRET");
    let mut checkout: Option<Arc<dyn CheckoutProvider>> = None;
    if env("GROUP_PASS_ENABLED").as_deref() == Some("1") {
        match env("STRIPE_SECRET_KEY").filter(|_| webhook_secret.is_some()) {
            Some(key) => checkout = Some(Arc::new(StripeCheckout::new(key))),
            None => eprintln!(
                "WARNING: GROUP_PASS_ENABLED=1 but STRIPE_SECRET_KEY or STRIPE_WEBHOOK_SECRET \
                 is missing — the group pass stays OFF and groups have no limit."
            ),
        }
    }
    GroupPass::new(checkout, webhook_secret, price_cents)
}

/// `drome-server stats` — print the daily totals and leave.
fn print_stats(db_path: &str) {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs() as i64);
    match db::open_read_only(db_path).and_then(|conn| stats::report(&conn, now)) {
        Ok(report) => print!("{report}"),
        Err(e) => {
            eprintln!("couldn't read {db_path}: {e}");
            std::process::exit(1);
        }
    }
}

#[tokio::main]
async fn main() {
    let db_path = std::env::var("DROME_DB").unwrap_or_else(|_| "drome-server.sqlite".to_owned());
    match std::env::args().nth(1).as_deref() {
        None => {}
        Some("stats") => return print_stats(&db_path),
        Some(other) => {
            eprintln!("unknown command {other:?}; run with no arguments to serve, or `stats`");
            std::process::exit(2);
        }
    }
    let bind = std::env::var("DROME_BIND").unwrap_or_else(|_| "0.0.0.0:8080".to_owned());
    let trusted_proxy_ip = std::env::var_os("DROME_TRUSTED_PROXY_IP").map(|value| {
        value
            .to_str()
            .and_then(|ip| ip.parse::<IpAddr>().ok())
            .unwrap_or_else(|| {
                eprintln!("DROME_TRUSTED_PROXY_IP must be a single IPv4 or IPv6 address");
                std::process::exit(1);
            })
    });
    // Beta default: everyone entitled (docs/PHASE2.md "Entitlements").
    let beta_all_entitled = std::env::var("BETA_ALL_ENTITLED")
        .map(|v| v != "false" && v != "0")
        .unwrap_or(true);
    // Local-dev auth affordance: OFF unless DROME_DEV_AUTH is exactly "1", so a
    // default (production) run can never mint synthetic sessions
    // (docs/PHASE2.md "Local dev auth (never production)").
    let dev_auth = std::env::var("DROME_DEV_AUTH")
        .map(|v| v == "1")
        .unwrap_or(false);
    // Guest cookie without `Secure`, for http://localhost only: OFF unless
    // DROME_INSECURE_COOKIES is exactly "1" (docs/WEB.md "Server additions").
    let insecure_cookies = std::env::var("DROME_INSECURE_COOKIES")
        .map(|v| v == "1")
        .unwrap_or(false);
    let group_pass = group_pass_from_env();
    let (open_seasons, unknown_seasons) =
        seasons::parse_open(&env("DROME_SEASONS").unwrap_or_default());
    if !unknown_seasons.is_empty() {
        eprintln!("WARNING: DROME_SEASONS names unknown seasons: {unknown_seasons:?}");
    }

    let mut conn = match db::open(&db_path) {
        Ok(conn) => conn,
        Err(e) => {
            eprintln!("failed to open/migrate db at {db_path}: {e}");
            std::process::exit(1);
        }
    };

    if let Err(e) = groups::admit_all_waiting(&mut conn, &group_pass) {
        // Nothing depends on it: a group settles again when its next seat opens.
        eprintln!("WARNING: some groups with people waiting could not be settled: {e}");
    }

    // Email OTP sender: Resend when configured, else a stderr logger (the flow
    // still works locally — read the code from the log). RESEND_FROM must be a
    // verified sender on the Resend account (e.g. "Drome <login@drome.day>").
    let email_sender: Arc<dyn EmailSender> = match std::env::var("RESEND_API_KEY") {
        Ok(key) if !key.trim().is_empty() => {
            let from = std::env::var("RESEND_FROM")
                .unwrap_or_else(|_| "Drome <login@drome.day>".to_owned());
            Arc::new(ResendSender::new(key, from))
        }
        _ => {
            eprintln!(
                "WARNING: RESEND_API_KEY unset — email sign-in codes are LOGGED, not emailed. \
                 Set RESEND_API_KEY (and RESEND_FROM) to deliver real email."
            );
            Arc::new(LogSender)
        }
    };

    // Operator notified on every new account (docs/specs.md "Accounts").
    // Defaults to jacob@stephens.page; override via DROME_SIGNUP_NOTIFY_TO, or
    // set it empty to disable. Delivery still requires a configured Resend
    // sender — with the LogSender fallback the notification is only logged.
    let signup_notify_to = std::env::var("DROME_SIGNUP_NOTIFY_TO")
        .unwrap_or_else(|_| "jacob@stephens.page".to_owned());

    let state = AppState::new(conn, Arc::new(JwtAppleVerifier::apple()), beta_all_entitled)
        .with_dev_auth(dev_auth)
        .with_trusted_proxy_ip(trusted_proxy_ip)
        .with_email_sender(email_sender)
        .with_signup_notify_to(Some(signup_notify_to))
        .with_insecure_cookies(insecure_cookies)
        .with_group_pass(group_pass)
        .with_public_url(&env("DROME_PUBLIC_URL").unwrap_or_default())
        .with_open_seasons(open_seasons);
    if insecure_cookies {
        eprintln!(
            "WARNING: DROME_INSECURE_COOKIES=1 — the guest cookie is sent WITHOUT Secure. \
             This is for http on a local machine only; NEVER run with this set in production."
        );
    }
    if dev_auth {
        eprintln!(
            "WARNING: DROME_DEV_AUTH=1 — POST /v1/auth/dev is ENABLED. It mints real \
             sessions for synthetic accounts WITHOUT Sign in with Apple. This is a \
             LOCAL-DEV affordance only; NEVER run with this set in production."
        );
    }
    let app = build_router(state);

    let listener = match tokio::net::TcpListener::bind(&bind).await {
        Ok(l) => l,
        Err(e) => {
            eprintln!("failed to bind {bind}: {e}");
            std::process::exit(1);
        }
    };
    eprintln!("drome-server listening on {bind} (db: {db_path})");
    if let Err(e) = axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .await
    {
        eprintln!("server error: {e}");
        std::process::exit(1);
    }
}
