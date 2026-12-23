//! Transactional email for the email six-digit OTP sign-in (docs/PHASE2.md
//! "Auth"). An `EmailSender` abstraction so the request handler stays provider-
//! agnostic and tests inject a recording sender. Production uses Resend; a
//! server with no `RESEND_API_KEY` falls back to logging the code (a local-dev
//! affordance, warned about at startup — never a real delivery path).

use crate::error::ApiError;

/// Sends the six-digit login code to an email address. Synchronous on purpose:
/// it mirrors the JWKS client (`ureq`, no async runtime), so a handler can call
/// it directly. Errors bubble up so the request handler can tell the user to
/// retry rather than silently drop a code they'll never receive.
pub trait EmailSender: Send + Sync {
    fn send_login_code(&self, to: &str, code: &str) -> Result<(), ApiError>;

    /// Notifies the operator (`to`) that a brand-new account was just created.
    /// `new_account_email` is the signer's email when known (`None` for an Apple
    /// private-relay account that shared no address). Fired best-effort by the
    /// auth handlers — a failure here must never block someone's sign-in — so the
    /// returned error is logged, not surfaced to the caller (docs/specs.md
    /// "Accounts": jacob@stephens.page is emailed on every new Drome account).
    fn send_signup_notification(
        &self,
        to: &str,
        new_account_email: Option<&str>,
    ) -> Result<(), ApiError>;
}

/// Fallback when `RESEND_API_KEY` is unset: logs the code to stderr instead of
/// emailing, so the flow is still exercisable locally (read the log). Like
/// `DROME_DEV_AUTH`, it is a dev affordance and `main` warns loudly about it.
pub struct LogSender;

impl EmailSender for LogSender {
    fn send_login_code(&self, to: &str, code: &str) -> Result<(), ApiError> {
        eprintln!("[email-otp] login code for {to}: {code}  (RESEND_API_KEY unset — NOT emailed)");
        Ok(())
    }

    fn send_signup_notification(
        &self,
        to: &str,
        new_account_email: Option<&str>,
    ) -> Result<(), ApiError> {
        let who = new_account_email.unwrap_or("(no email shared)");
        eprintln!("[signup-notify] new Drome account ({who}) — would notify {to}  (RESEND_API_KEY unset — NOT emailed)");
        Ok(())
    }
}

/// Production sender: Resend's transactional email API. Synchronous `ureq`
/// (same client the JWKS fetch uses) so it is safe from an Axum handler without
/// spawning; the code row is written before the send and cleaned up if it fails.
pub struct ResendSender {
    api_key: String,
    /// RFC 5322 From, e.g. `Drome <login@drome.day>`.
    from: String,
}

impl ResendSender {
    pub fn new(api_key: String, from: String) -> Self {
        Self { api_key, from }
    }

    /// Posts one transactional email to Resend. Shared by every message this
    /// sender delivers so the auth header / endpoint / error handling live in
    /// one place. The provider's response is opaque to the client; on any error
    /// we surface `err_msg` and never leak Resend's body.
    fn post(
        &self,
        to: &str,
        subject: &str,
        text: &str,
        html: &str,
        err_msg: &'static str,
    ) -> Result<(), ApiError> {
        let result = ureq::post("https://api.resend.com/emails")
            .set("Authorization", &format!("Bearer {}", self.api_key))
            .send_json(serde_json::json!({
                "from": self.from,
                "to": [to],
                "subject": subject,
                "text": text,
                "html": html,
            }));
        match result {
            Ok(_) => Ok(()),
            Err(_) => Err(ApiError::bad_gateway(err_msg)),
        }
    }
}

fn escape_html(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for ch in value.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(ch),
        }
    }
    out
}

struct EmailMessage {
    subject: String,
    text: String,
    html: String,
}

fn login_code_message(code: &str) -> EmailMessage {
    let subject = format!("{code} is your Drome sign-in code");
    let text = format!(
        "Your Drome sign-in code is {code}.\n\nIt expires in 10 minutes. \
         If you didn't request it, you can ignore this email."
    );
    let code_html = escape_html(code);
    let html = format!(
        "<div style=\"font-family:-apple-system,Segoe UI,Roboto,sans-serif;color:#2b2118\">\
           <p>Your Drome sign-in code is:</p>\
           <p style=\"font-size:30px;font-weight:800;letter-spacing:6px;margin:12px 0\">{code_html}</p>\
           <p style=\"color:#6b5d4d\">It expires in 10 minutes. \
             If you didn't request it, you can ignore this email.</p>\
         </div>"
    );
    EmailMessage {
        subject,
        text,
        html,
    }
}

fn signup_notification_message(new_account_email: Option<&str>) -> EmailMessage {
    let who = new_account_email.unwrap_or("(no email shared)");
    let subject = "New Drome account created".to_owned();
    let text = format!("A new Drome account was just created.\n\nEmail: {who}");
    let who_html = escape_html(who);
    let html = format!(
        "<div style=\"font-family:-apple-system,Segoe UI,Roboto,sans-serif;color:#2b2118\">\
           <p>A new Drome account was just created.</p>\
           <p><strong>Email:</strong> {who_html}</p>\
         </div>"
    );
    EmailMessage {
        subject,
        text,
        html,
    }
}

impl EmailSender for ResendSender {
    fn send_login_code(&self, to: &str, code: &str) -> Result<(), ApiError> {
        let msg = login_code_message(code);
        self.post(
            to,
            &msg.subject,
            &msg.text,
            &msg.html,
            "couldn't send the code — try again",
        )
    }

    fn send_signup_notification(
        &self,
        to: &str,
        new_account_email: Option<&str>,
    ) -> Result<(), ApiError> {
        let msg = signup_notification_message(new_account_email);
        self.post(
            to,
            &msg.subject,
            &msg.text,
            &msg.html,
            "couldn't send signup notification",
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn signup_notification_escapes_account_email_in_html() {
        let raw = r#"<b>bold</b>&"q" 'x'@example.test"#;
        let msg = signup_notification_message(Some(raw));
        let (text, html) = (&msg.text, &msg.html);
        assert!(
            !html.contains(raw),
            "raw HTML special characters must not appear verbatim in HTML: {html}"
        );
        assert!(
            html.contains("&lt;b&gt;bold&lt;/b&gt;"),
            "escaped form must appear in HTML: {html}"
        );
        assert!(html.contains("&amp;"), "ampersand must be escaped: {html}");
        assert!(html.contains("&quot;"), "quote must be escaped: {html}");
        assert!(
            html.contains("&#39;") || html.contains("&apos;"),
            "apostrophe must be escaped: {html}"
        );
        assert!(text.contains(raw), "plain text part keeps the raw address");
    }

    #[test]
    fn login_code_escapes_code_in_html() {
        let raw = "<script>alert(1)</script>";
        let msg = login_code_message(raw);
        let (text, html) = (&msg.text, &msg.html);
        assert!(
            !html.contains(raw),
            "raw HTML must not appear verbatim in HTML: {html}"
        );
        assert!(
            html.contains("&lt;script&gt;"),
            "escaped form expected: {html}"
        );
        assert!(text.contains(raw), "plain text part keeps the raw code");
    }

    #[test]
    fn escape_html_does_not_double_unescape_entities() {
        assert_eq!(escape_html("&lt;"), "&amp;lt;");
        assert_eq!(escape_html("a & b < c"), "a &amp; b &lt; c");
    }

    #[test]
    fn ordinary_email_and_code_are_unchanged_in_html() {
        let html = signup_notification_message(Some("plain.user+tag@example.com")).html;
        assert!(html.contains("plain.user+tag@example.com"), "{html}");
        let html = login_code_message("123456").html;
        assert!(html.contains("123456"), "{html}");
        let html = signup_notification_message(None).html;
        assert!(html.contains("(no email shared)"), "{html}");
    }
}
