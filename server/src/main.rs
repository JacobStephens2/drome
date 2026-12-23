//! drome-server binary entrypoint. Runs embedded migrations at startup, then
//! serves the `/v1` API. Local dev: `cargo run -p drome-server` with a SQLite
//! file beside it (docs/PHASE2.md "Dev process").

use std::net::{IpAddr, SocketAddr};
use std::sync::Arc;

use drome_server::email::{EmailSender, LogSender, ResendSender};
use drome_server::jwks::JwtAppleVerifier;
use drome_server::{build_router, db, AppState};

#[tokio::main]
async fn main() {
    let db_path = std::env::var("DROME_DB").unwrap_or_else(|_| "drome-server.sqlite".to_owned());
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

    let conn = match db::open(&db_path) {
        Ok(conn) => conn,
        Err(e) => {
            eprintln!("failed to open/migrate db at {db_path}: {e}");
            std::process::exit(1);
        }
    };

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
        .with_signup_notify_to(Some(signup_notify_to));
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
