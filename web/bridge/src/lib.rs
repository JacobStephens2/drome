//! `drome-core` behind one JSON call, for the browser (docs/WEB.md, "Core in
//! the browser"). Nothing here decides anything: every method maps onto the
//! `DromeStore` method of the same name. The dispatcher also builds natively,
//! so a script of calls can be replayed on both and compared.

use std::sync::Arc;

use drome_core::{DromeError, DromeStore, LocalInstant};
use serde::de::DeserializeOwned;
use serde::Serialize;
use serde_json::{json, Map, Value};

pub struct Session {
    store: Arc<DromeStore>,
}

/// Named arguments of one call.
struct Args(Map<String, Value>);

impl Args {
    fn get<T: DeserializeOwned>(&mut self, name: &str) -> Result<T, DromeError> {
        // A missing key reads as null, so optional arguments can be left out.
        serde_json::from_value(self.0.remove(name).unwrap_or(Value::Null))
            .map_err(|e| DromeError::InvalidArgument(format!("{name}: {e}")))
    }

    fn now(&mut self) -> Result<LocalInstant, DromeError> {
        self.get("now")
    }

    fn date(&mut self) -> Result<Option<String>, DromeError> {
        self.get("effective_date")
    }
}

fn out<T: Serialize>(value: T) -> Result<Value, DromeError> {
    Ok(serde_json::to_value(value)?)
}

impl Session {
    pub fn open(image: Option<&[u8]>) -> Result<Self, DromeError> {
        Ok(Self {
            store: DromeStore::open_image(image)?,
        })
    }

    pub fn image(&self) -> Result<Vec<u8>, DromeError> {
        self.store.image()
    }

    /// `{"ok": …}` or `{"err": {"code", "message"}}`. Never panics on input.
    pub fn call(&self, method: &str, args: &str) -> String {
        let result = serde_json::from_str::<Map<String, Value>>(args)
            .map_err(DromeError::from)
            .and_then(|map| self.dispatch(method, Args(map)));
        match result {
            Ok(ok) => json!({ "ok": ok }),
            Err(e) => json!({ "err": { "code": code(&e), "message": e.to_string() } }),
        }
        .to_string()
    }

    fn dispatch(&self, method: &str, mut a: Args) -> Result<Value, DromeError> {
        let s = &self.store;
        match method {
            "active_challenge" => out(s.active_challenge()?),
            "create_challenge" => out(s.create_challenge(a.get("challenge")?)?),
            "update_presets" => out(s.update_presets(a.get("presets")?, a.now()?)?),
            "container_presets" => out(s.container_presets()?),
            "set_extra_enabled" => {
                out(s.set_extra_enabled(a.get("id")?, a.get("enabled")?, a.now()?)?)
            }
            "extra_defs" => out(s.extra_defs()?),
            "set_current_book" => out(s.set_current_book(a.get("title")?, a.now()?)?),
            "set_water_goal" => out(s.set_water_goal(a.get("ml")?, a.now()?)?),
            "set_day_cutoff" => out(s.set_day_cutoff(a.get("minutes")?, a.now()?)?),
            "set_diet_description" => out(s.set_diet_description(a.get("desc")?, a.now()?)?),
            "set_waking_window" => out(s.set_waking_window(
                a.get("start_minutes")?,
                a.get("end_minutes")?,
                a.now()?,
            )?),
            "set_start_date" => out(s.set_start_date(a.get("start_date")?, a.now()?)?),
            "log_water" => out(s.log_water(a.get("ml")?, a.now()?, a.date()?)?),
            "log_water_adjustment" => {
                out(s.log_water_adjustment(a.get("ml")?, a.now()?, a.date()?)?)
            }
            "log_workout" => out(s.log_workout(
                a.get("duration_min")?,
                a.get("outdoor")?,
                a.get("note")?,
                a.get("started_at")?,
                a.now()?,
                a.date()?,
            )?),
            "log_reading" => {
                out(s.log_reading(a.get("book_title")?, a.get("pages")?, a.now()?, a.date()?)?)
            }
            "log_diet_ok" => out(s.log_diet_ok(a.now()?, a.date()?)?),
            "log_no_junk_ok" => out(s.log_no_junk_ok(a.now()?, a.date()?)?),
            "log_photo_done" => out(s.log_photo_done(a.get("photo_ref")?, a.now()?, a.date()?)?),
            "log_extra_done" => out(s.log_extra_done(a.get("extra_id")?, a.now()?, a.date()?)?),
            "close_day" => out(s.close_day(a.get("date")?, a.now()?)?),
            "revoke_event" => out(s.revoke_event(a.get("event_uuid")?, a.now()?)?),
            "revoke_task" => out(s.revoke_task(a.get("date")?, a.get("task")?, a.now()?)?),
            "backfill_days" => out(s.backfill_days(a.get("days")?, a.now()?)?),
            "day_state" => out(s.day_state(a.get("date")?, a.now()?)?),
            "water_log" => out(s.water_log(a.get("date")?, a.now()?)?),
            "today" => out(s.today(a.now()?)?),
            "summary" => out(s.summary(a.now()?)?),
            "calendar" => out(s.calendar(a.get("from_date")?, a.get("to_date")?, a.now()?)?),
            "day_board_snapshot" => out(s.day_board_snapshot(a.now()?, a.get("include_history")?)?),
            "water_state" => out(s.water_state(a.now()?)?),
            "check_chug" => out(s.check_chug(a.now()?, a.get("add_ml")?)?),
            "share_card" => out(s.share_card(a.get("date")?, a.now()?)?),
            "export_json" => out(s.export_json(a.now()?)?),
            "export_csv" => out(s.export_csv(a.now()?)?),
            "import_json" => out(s.import_json(a.get("snapshot")?)?),
            "reset_all_data" => out(s.reset_all_data()?),
            "prepare_sync" => out(s.prepare_sync(a.get("context")?, a.get("limit")?)?),
            "apply_sync_response" => {
                out(s.apply_sync_response(a.get("local_context")?, a.get("response")?)?)
            }
            other => Err(DromeError::InvalidArgument(format!(
                "unknown method {other:?}"
            ))),
        }
    }
}

/// Stable names the interface can branch on; the message is for people.
fn code(e: &DromeError) -> &'static str {
    match e {
        DromeError::Database(_) => "database",
        DromeError::Serialization(_) => "serialization",
        DromeError::InvalidDate(_) => "invalid_date",
        DromeError::InvalidArgument(_) => "invalid_argument",
        DromeError::NoActiveChallenge => "no_active_challenge",
        DromeError::ActiveChallengeExists => "active_challenge_exists",
        DromeError::EventNotFound(_) => "event_not_found",
        DromeError::TaskNotRevocable(_) => "task_not_revocable",
        DromeError::UnknownExtra(_) => "unknown_extra",
        DromeError::TimeOutOfRange => "time_out_of_range",
        DromeError::Internal(_) => "internal",
    }
}

#[cfg(all(target_arch = "wasm32", target_os = "unknown"))]
mod browser {
    use wasm_bindgen::prelude::*;

    #[wasm_bindgen]
    pub struct Core(super::Session);

    #[wasm_bindgen]
    impl Core {
        #[wasm_bindgen(constructor)]
        pub fn new(image: Option<Vec<u8>>) -> Result<Core, JsError> {
            super::Session::open(image.as_deref())
                .map(Core)
                .map_err(|e| JsError::new(&e.to_string()))
        }

        pub fn call(&self, method: &str, args: &str) -> String {
            self.0.call(method, args)
        }

        pub fn image(&self) -> Result<Vec<u8>, JsError> {
            self.0.image().map_err(|e| JsError::new(&e.to_string()))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: &str = r#"{"epoch_secs":1782054000,"tz_offset_secs":-14400}"#;

    fn started() -> Session {
        let s = Session::open(None).unwrap();
        let made = s.call(
            "create_challenge",
            &format!(
                r#"{{"challenge":{{"ruleset":"flexible","start_date":"2026-06-21","length_days":75,
                "day_cutoff_minutes":240,"waking_start_minutes":420,"waking_end_minutes":1320,
                "initial_water_goal_ml":3785,"created_at":{NOW}}}}}"#
            ),
        );
        assert!(made.starts_with(r#"{"ok""#), "{made}");
        s
    }

    fn export(s: &Session) -> String {
        s.call("export_json", &format!(r#"{{"now":{NOW}}}"#))
    }

    #[test]
    fn an_image_reopens_to_the_same_store() {
        let s = started();
        let logged = s.call("log_water", &format!(r#"{{"ml":500,"now":{NOW}}}"#));
        assert!(logged.contains(r#""water_ml":500"#), "{logged}");

        let image = s.image().unwrap();
        let again = Session::open(Some(&image)).unwrap();
        assert_eq!(export(&s), export(&again));

        // The reopened store still takes writes, and stays append-only.
        let more = again.call("log_water", &format!(r#"{{"ml":250,"now":{NOW}}}"#));
        assert!(more.contains(r#""water_ml":750"#), "{more}");
        assert_eq!(again.image().unwrap().len() % 4096, 0);
    }

    #[test]
    fn a_damaged_image_is_refused() {
        let mut image = started().image().unwrap();
        assert!(Session::open(Some(&image[..100])).is_err());
        assert!(Session::open(Some(&[])).is_err());
        let n = image.len();
        for b in &mut image[4096..n] {
            *b = 0xA5;
        }
        assert!(Session::open(Some(&image)).is_err());
    }

    #[test]
    fn bad_input_is_an_error_with_a_code() {
        let s = Session::open(None).unwrap();
        assert!(s.call("nope", "{}").contains("invalid_argument"));
        assert!(s.call("today", "not json").contains("serialization"));
        assert!(s
            .call("today", &format!(r#"{{"now":{NOW}}}"#))
            .contains("no_active_challenge"));
    }
}
