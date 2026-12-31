//! Native half: makes histories from seeds, replays each through drome-web built for this machine and
//! writes (call, arguments, answer) frames to stdout for the browser half (web.mjs).
//!   par <bulk|step|fuzz> <first seed> <count>
mod gen;
use drome_web::Session;
use gen::*;
use serde_json::{json, Value};
use std::io::Write;
use std::sync::atomic::{AtomicU64, Ordering};

// Every random UUID comes from here on this side, and from the same stream on the browser side, so
// answers can be compared byte for byte with nothing canonicalised away.
static RNG: AtomicU64 = AtomicU64::new(1);
#[no_mangle]
pub unsafe extern "C" fn getrandom(buf: *mut u8, len: usize, _f: u32) -> isize {
    let mut s = RNG.load(Ordering::Relaxed) as u32;
    for i in 0..len {
        if i % 4 == 0 { s = s.wrapping_add(0x6D2B79F5) }
        *buf.add(i) = (mix(s) >> (8 * (i % 4))) as u8;
    }
    RNG.store(s as u64, Ordering::Relaxed);
    len as isize
}
fn mix(s: u32) -> u32 { let mut t = (s ^ (s >> 15)).wrapping_mul(1 | s); t = t.wrapping_add((t ^ (t >> 7)).wrapping_mul(61 | t)) ^ t; t ^ (t >> 14) }

struct Run { s: Session, buf: Vec<u8>, n: u32 }
impl Run {
    fn frame(&mut self, m: &str, a: &str, o: &str) { self.n += 1; for x in [m, a, o] { self.buf.extend((x.len() as u32).to_le_bytes()); self.buf.extend(x.as_bytes()) } }
    fn call(&mut self, m: &str, a: &str) -> String {
        let s = &self.s;
        let o = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| s.call(m, a))).unwrap_or_else(|_| "PANIC".into());
        if o == "PANIC" { self.s = Session::open(None).unwrap() }
        self.frame(m, a, &o); o
    }
    fn c(&mut self, m: &str, a: Value) -> Value { let o = self.call(m, &a.to_string()); serde_json::from_str(&o).unwrap_or(json!({"err": {"code": "PANIC"}})) }
    fn reopen(&mut self) { let i = self.s.image().unwrap(); self.s = Session::open(Some(&i)).unwrap(); self.frame("#reopen", "", "") }
}

fn hostile_id(r: &mut R) -> String { match r.i(0, 6) { 0 => "a".into(), 1 => "x".repeat(64), 2 => "x".repeat(65), 3 => "💧".into(), 4 => " ".into(), 5 => "".into(), _ => "ID with \"quotes\"\u{0}".into() } }

struct Wire { events: Vec<Value>, ids: Vec<String> }
/// turns a life into wire events: revokes aimed at real targets, old schema versions, doubles, conflicts
fn wire(r: &mut R, acts: &[Act], ch: &str) -> Wire {
    let mut w = Wire { events: vec![], ids: vec![] };
    let legacy = if r.p(25.0) { r.i(0, acts.len() as i64) } else { 0 } as usize;
    for (i, a) in acts.iter().enumerate() {
        let id = if r.p(0.1) { hostile_id(r) } else { uuid(r) };
        let (kind, mut p) = if a.kind == "revoke" {
            let t = if w.ids.is_empty() || r.p(4.0) { uuid(r) } else if r.p(60.0) { w.ids[w.ids.len() - 1 - r.i(0, (w.ids.len() as i64 - 1).min(8)) as usize].clone() } else { r.pick(&w.ids).clone() };
            ("revoked", json!({"event_uuid": t}))
        } else { (a.kind, a.p.clone()) };
        let v = if i < legacy { 1 } else { *r.pick(&[2, 2, 2, 2, 2, 2, 2, 3]) };
        if kind == "day_backfilled" && v == 1 && r.p(70.0) { p.as_object_mut().unwrap().remove("no_junk"); }
        let mut ptext = p.to_string();
        if r.p(0.3) && ptext.ends_with('}') { let sep = if ptext == "{}" { "" } else { "," }; let x = nasty(r).replace("1e400", "1").replace("\"\\ud800\"", "0"); ptext.insert_str(ptext.len() - 1, &format!("{sep}\"extra\":{x}")) }
        let eff = if kind == "day_backfilled" { p["date"].as_str().map(str::to_owned) } else { a.eff.clone() };
        let chid = if r.p(0.7) { uuid(r) } else { ch.to_owned() };
        let e = json!({"uuid": id, "challenge_id": chid, "logged_at_epoch": a.e, "tz_offset_secs": a.tz, "effective_date": eff, "kind": kind, "payload_json": ptext, "schema_version": v});
        w.events.push(e.clone()); w.ids.push(id);
        if r.p(0.8) { let mut d = e.clone(); if r.p(60.0) { d["payload_json"] = json!("{\"ml\":777}"); d["kind"] = json!("water_add"); d["logged_at_epoch"] = json!(a.e + 5) } w.events.push(d) }
    }
    if r.p(12.0) { for _ in 0..w.events.len() / 2 { let (a, b) = (r.i(0, w.events.len() as i64 - 1) as usize, r.i(0, w.events.len() as i64 - 1) as usize); w.events.swap(a, b) } }
    w
}
fn corrupt(r: &mut R, e: &mut Value) {
    match r.i(0, 12) {
        0 => e["kind"] = json!("naps"), 1 => e["uuid"] = json!(hostile_id(r)), 2 => e["schema_version"] = json!(*r.pick(&[0, 1001, -1])), 3 => e["logged_at_epoch"] = json!(*r.pick(&[i64::MAX, i64::MIN])),
        4 => e["effective_date"] = json!(*r.pick(&["2026-02-30", "x", "", "2026-1-1"])), 5 => e["payload_json"] = json!("{\"ml\":"),
        6 => { e["kind"] = json!("water_add"); e["payload_json"] = json!(*r.pick(&["{\"ml\":0}", "{\"ml\":-5}", "{\"ml\":10001}", "{\"ml\":1.5}", "{}", "null", "{\"ml\":9223372036854775808}"])) }
        7 => { e["kind"] = json!("workout"); e["payload_json"] = json!("{\"duration_min\":1441,\"outdoor\":true}") } 8 => e["payload_json"] = json!(format!("{{\"ml\":5,\"x\":\"{}\"}}", "y".repeat(4096))),
        9 => { e["kind"] = json!("day_closed"); e["payload_json"] = json!(*r.pick(&["{}", "{\"date\":5}", "{\"date\":\"nope\"}"])) } 10 => { e["kind"] = json!("day_backfilled"); e["payload_json"] = json!("{\"date\":\"2026-01-01\"}") }
        11 => { e["kind"] = json!("cutoff_changed"); e["payload_json"] = json!("{\"day_cutoff_minutes\":1440}") } _ => { e["kind"] = json!("revoked"); e["payload_json"] = json!(*r.pick(&["{}", "{\"event_uuid\":7}"])) }
    }
}

fn presets(r: &mut R) -> Value { let n = r.i(0, 4); json!((0..n).map(|i| json!({"id": format!("p{}", if r.p(4.0) { 0 } else { i }), "name": if r.p(1.0) { " ".into() } else { format!("{}{}", *r.pick(&["Bottle", "Кружка", "🥤"]), i) }, "ml": *r.pick(&[1, 473, 710, 946, 10_000]), "sort_order": r.i(-2, 2)})).collect::<Vec<_>>()) }
fn extras(r: &mut R) -> Value { json!(EXTRAS.iter().enumerate().map(|(i, id)| json!({"id": id, "name": if i == 0 { "Apply to a job" } else { *id }, "cadence": if i == 1 { "daily" } else { "weekly" }, "enabled": r.p(75.0)})).collect::<Vec<_>>()) }

/// Reads at one moment. export_json first: the third opinion builds itself from it.
fn reads(r: &mut R, t: &mut Run, e: i64, tz: i64, start: i64, deep: bool) {
    let now = inst(e, tz); let n = json!({ "now": now });
    let today = (e + tz).div_euclid(DAY);
    t.c("export_json", n.clone());
    t.c("day_board_snapshot", json!({"now": now, "include_history": r.p(70.0)}));
    t.c("summary", n.clone());
    let (a, b) = (start - r.i(0, 3), today.clamp(start - 30, start + 400) + r.i(0, 4));
    t.c("calendar", json!({"now": now, "from_date": date(a.min(b)), "to_date": date(b)}));
    let some = r.i(1, 3);
    for i in 0..some { let d = date(match i { 0 => today, 1 => today - 1, _ => start + r.i(-3, 80) }); t.c("day_state", json!({"now": now, "date": d})); t.c("water_log", json!({"now": now, "date": d})); if i != 1 { t.c("share_card", json!({"now": now, "date": d})); } }
    t.c("check_chug", json!({"now": now, "add_ml": *r.pick(&[0, 500, 1000, 1001])}));
    if deep || r.p(25.0) { for m in ["today", "water_state", "export_csv", "active_challenge", "container_presets", "extra_defs"] { t.c(m, n.clone()); } }
}

/// One API call standing for `a`; remembers the ids it made.
fn api(r: &mut R, t: &mut Run, a: &Act, ids: &mut Vec<String>) {
    let now = inst(a.e, a.tz); let mut p = json!({ "now": now, "effective_date": a.eff });
    let mut put = |src: &Value, map: &[(&str, &str)]| for (from, to) in map { p[*to] = src[*from].clone() };
    let m = match a.kind {
        "water_add" => { put(&a.p, &[("ml", "ml")]); "log_water" } "water_adjust" => { put(&a.p, &[("ml", "ml")]); "log_water_adjustment" }
        "workout" => { put(&a.p, &[("duration_min", "duration_min"), ("outdoor", "outdoor"), ("note", "note"), ("started_at", "started_at")]); "log_workout" }
        "reading" => { put(&a.p, &[("book_title", "book_title"), ("pages", "pages")]); "log_reading" } "diet_ok" => "log_diet_ok", "no_junk_ok" => "log_no_junk_ok",
        "photo_done" => { put(&a.p, &[("photo_ref", "photo_ref")]); "log_photo_done" } "extra_done" => { put(&a.p, &[("extra_id", "extra_id")]); "log_extra_done" }
        "day_closed" => { put(&a.p, &[("date", "date")]); "close_day" } "goal_changed" => { put(&a.p, &[("water_goal_ml", "ml")]); "set_water_goal" } "cutoff_changed" => { put(&a.p, &[("day_cutoff_minutes", "minutes")]); "set_day_cutoff" }
        "day_backfilled" => {
            let mut v = vec![a.p.clone()]; if r.p(30.0) { let mut q = a.p.clone(); q["photo"] = json!(false); q["date"] = json!(date((a.e + a.tz).div_euclid(DAY) - 3)); v.push(q) }
            if r.p(80.0) { for d in v.iter_mut() { let x: Vec<Value> = d["extra_ids"].as_array().unwrap().iter().filter(|x| **x == json!("job_application")).cloned().collect(); d["extra_ids"] = json!(x) } }
            p["days"] = json!(v); "backfill_days"
        }
        "revoke" => {
            let day = (a.e + a.tz).div_euclid(DAY);
            if r.p(50.0) { p["date"] = json!(date(day - if r.p(70.0) { 0 } else { r.i(0, 3) })); p["task"] = r.pick(&[json!("Diet"), json!("NoJunk"), json!("Photo"), json!("Reading"), json!({"Extra": {"id": "job_application"}}), json!({"Extra": {"id": "stretch"}})]).clone(); "revoke_task" }
            else { p["event_uuid"] = json!(if ids.is_empty() || r.p(3.0) { uuid(r) } else if r.p(60.0) { ids[ids.len() - 1].clone() } else { r.pick(ids).clone() }); "revoke_event" }
        }
        k => unreachable!("{k}"),
    };
    let o = t.c(m, p);
    if let Some(u) = o["ok"]["event_uuid"].as_str() { ids.push(u.to_owned()) }
}
fn setting(r: &mut R, t: &mut Run, e: i64, tz: i64, start: i64) {
    let now = inst(e, tz);
    match r.i(0, 6) {
        0 => { let v = presets(r); t.c("update_presets", json!({"now": now, "presets": v})) } 1 => t.c("set_extra_enabled", json!({"now": now, "id": *r.pick(&["job_application", "stretch", "nope"]), "enabled": r.p(80.0)})),
        2 => { let v = text(r); t.c("set_current_book", json!({"now": now, "title": v})) } 3 => { let v = text(r); t.c("set_diet_description", json!({"now": now, "desc": v})) }
        4 => { let a = r.i(0, 1440); t.c("set_waking_window", json!({"now": now, "start_minutes": a, "end_minutes": r.i(0, 1441)})) }
        _ => t.c("set_start_date", json!({"now": now, "start_date": date(start + r.i(-6, 6))})),
    };
}

fn challenge_json(r: &mut R, c: &Cfg, id: &str) -> Value { let mut v = new_challenge(r, c); v["id"] = json!(id); v["active"] = json!(true); v }

fn bulk(r: &mut R, t: &mut Run) {
    let c = cfg(r, 14); let ch = uuid(r); let k = *r.pick(&[0.3, 1.0, 1.0, 2.0]); let acts = life(r, &c, k);
    let w = wire(r, &acts, &ch); let last = acts.iter().map(|a| a.e).max().unwrap_or(c.created.0);
    let dev = uuid(r); let mut lc = json!({"context": "acct", "reset_epoch": 0});
    if r.p(25.0) {
        // import_json of a snapshot no app wrote
        let ev: Vec<Value> = w.events.iter().filter(|e| e["challenge_id"] == json!(ch)).map(|e| {
            let mut v = json!({"uuid": e["uuid"], "logged_at_epoch": e["logged_at_epoch"], "tz_offset_secs": e["tz_offset_secs"], "kind": e["kind"], "payload": serde_json::from_str::<Value>(e["payload_json"].as_str().unwrap()).unwrap_or(json!(1e300))});
            if e["effective_date"] != Value::Null { v["effective_date"] = e["effective_date"].clone() } if e["schema_version"] != json!(1) { v["schema_version"] = e["schema_version"].clone() } v }).collect();
        let mut seen = std::collections::BTreeSet::new(); let keep = r.p(3.0);
        let ev: Vec<Value> = ev.into_iter().filter(|e| keep || seen.insert(e["uuid"].to_string())).collect();
        let mut snap = json!({"export_schema_version": if r.p(1.0) { 2 } else { 1 }, "challenge": challenge_json(r, &c, &ch), "container_presets": presets(r), "extra_defs": extras(r), "events": ev});
        if r.p(3.0) { let n = r.i(0, 6) as usize; if let Some(e) = snap["events"].get_mut(n) {
            let mut w = json!({"payload_json": e["payload"].to_string(), "kind": e["kind"], "uuid": e["uuid"]}); corrupt(r, &mut w);
            for k in ["kind", "uuid", "logged_at_epoch", "effective_date", "schema_version"] { if w[k] != Value::Null { e[k] = w[k].clone() } }
            if let Ok(p) = serde_json::from_str(w["payload_json"].as_str().unwrap()) { e["payload"] = p } } }
        let o = t.c("import_json", json!({"snapshot": snap.to_string()}));
        if o["err"] != Value::Null { snap["container_presets"] = json!([]); snap["export_schema_version"] = json!(1); let o = t.c("import_json", json!({"snapshot": snap.to_string()})); if o["err"] != Value::Null && r.p(80.0) { snap["events"] = json!([]); t.c("import_json", json!({"snapshot": snap.to_string()})); } }
        if r.p(5.0) { t.c("import_json", json!({"snapshot": snap.to_string()})); }
    } else {
        let local_first = r.p(10.0); if local_first { let v = new_challenge(r, &c); t.c("create_challenge", json!({"challenge": v})); let l = t.c("prepare_sync", json!({"context": "acct", "limit": 100})); lc = l["ok"]["local_context"].clone() }
        let config = json!({"challenge": {"updated_at_epoch": c.created.0 + 1, "device_id": dev, "challenge": challenge_json(r, &c, &ch)}, "presets": {"updated_at_epoch": c.created.0, "device_id": dev, "challenge_id": ch, "presets": if r.p(70.0) { json!([]) } else { presets(r) }}, "extras": {"updated_at_epoch": c.created.0, "device_id": dev, "challenge_id": ch, "extras": extras(r)}});
        let winner = if local_first || r.p(5.0) { json!(ch) } else { Value::Null };
        let send = |r: &mut R, t: &mut Run, ev: &[Value], cfg: &str, seq: i64| {
            let resp = |ev: &[Value]| json!({"local_context": lc, "response": {"acked_uuids": [], "config_json": cfg, "winner_challenge_id": winner, "events": ev, "new_last_server_seq": seq}});
            if r.p(1.5) && !ev.is_empty() { let mut bad = ev.to_vec(); let i = r.i(0, ev.len() as i64 - 1) as usize; corrupt(r, &mut bad[i]); t.c("apply_sync_response", resp(&bad)); }
            let o = t.c("apply_sync_response", resp(ev));
            if o["err"] != Value::Null { // a hostile id got in: keep only clean ones
                let clean: Vec<Value> = ev.iter().filter(|e| e["uuid"].as_str().unwrap().len() == 36).cloned().collect(); t.c("apply_sync_response", resp(&clean)); }
        };
        let mut c1 = config.clone(); let cfg_s = config.to_string();
        let parts = r.i(1, 3); let step = (w.events.len() as i64 / parts).max(1) as usize;
        if r.p(5.0) && winner == Value::Null { send(r, t, &w.events[..step.min(w.events.len())], "{}", 3); }
        send(r, t, &[], &cfg_s, 1);
        if config["presets"]["presets"] != json!([]) { c1["presets"]["presets"] = json!([]); send(r, t, &[], &c1.to_string(), 1) } // a doubled preset id refuses the block; this one goes in
        let mut i = 0; let again = c1.to_string();
        while i < w.events.len() { let j = (i + step).min(w.events.len()); let cfg = if r.p(10.0) || winner != Value::Null { again.as_str() } else { "{}" }; send(r, t, &w.events[i..j], cfg, j as i64); i = j }
        if r.p(10.0) { let mut c2 = c1.clone(); c2["challenge"]["updated_at_epoch"] = json!(c.created.0 + *r.pick(&[0, 1, 2, 900])); c2["challenge"]["device_id"] = json!(uuid(r)); c2["challenge"]["challenge"]["start_date"] = json!(date(c.start + r.i(-3, 3))); c2["challenge"]["challenge"]["current_book"] = json!("other"); send(r, t, &[], &c2.to_string(), 2) }
    }
    let far = if r.p(12.0) { *r.pick(&[3599, 3600, 3600, 3601]) } else { match r.i(0, 9) { 0 => r.i(-3 * DAY, 0), 1..=4 => r.i(0, 20_000), 5..=7 => r.i(0, DAY), _ => r.i(DAY, 40 * DAY) } };
    let z = if r.p(85.0) { c.zone } else { r.i(0, ZONES.len() as i64 - 1) as usize };
    let mut e = last + far; let tz = |e| offset(z, e);
    reads(r, t, e, tz(e), c.start, false);
    if r.p(30.0) {
        let mut ids: Vec<String> = w.ids.clone(); let k = r.i(1, 5); let d = (e + tz(e)).div_euclid(DAY);
        let more = life(r, &Cfg { start: d, lived: 1, zone: z, ..c }, 3.0);
        for a in more.iter().take(k as usize) { api(r, t, a, &mut ids); e = a.e }
        if r.p(20.0) { setting(r, t, e, tz(e), c.start) } if r.p(20.0) { t.reopen() }
        if r.p(15.0) { t.c("prepare_sync", json!({"context": *r.pick(&["acct", "other"]), "limit": r.i(0, 50)})); }
        let e2 = e + r.i(0, 90_000); reads(r, t, e2, tz(e2), c.start, false);
    }
}

/// A short life, loaded in one go and read once, for sheer numbers.
fn swift(r: &mut R, t: &mut Run) {
    let max = r.i(1, 5); let mut c = cfg(r, max); c.lived = c.lived.min(9); if r.p(85.0) { c.len = r.i(1, 12) }
    let ch = uuid(r); let k = *r.pick(&[0.6, 1.0, 1.7]); let acts = life(r, &c, k); let w = wire(r, &acts, &ch); let last = acts.iter().map(|a| a.e).max().unwrap_or(c.created.0); let dev = uuid(r);
    let config = json!({"challenge": {"updated_at_epoch": c.created.0, "device_id": dev, "challenge": challenge_json(r, &c, &ch)}, "extras": {"updated_at_epoch": c.created.0, "device_id": dev, "challenge_id": ch, "extras": extras(r)}}).to_string();
    let resp = |ev: &[Value]| json!({"local_context": {"context": "acct", "reset_epoch": 0}, "response": {"acked_uuids": [], "config_json": config, "winner_challenge_id": null, "events": ev, "new_last_server_seq": 1}});
    if t.c("apply_sync_response", resp(&w.events))["err"] != Value::Null { let clean: Vec<Value> = w.events.iter().filter(|e| e["uuid"].as_str().unwrap().len() == 36).cloned().collect(); t.c("apply_sync_response", resp(&clean)); }
    let e = last + if r.p(15.0) { *r.pick(&[3599, 3600, 3600, 3601]) } else { match r.i(0, 9) { 0 => r.i(-3 * DAY, 0), 1..=5 => r.i(0, 20_000), 6..=8 => r.i(0, DAY), _ => r.i(DAY, 9 * DAY) } }; let tz = offset(c.zone, e); let now = inst(e, tz);
    t.c("export_json", json!({ "now": now })); t.c("day_board_snapshot", json!({"now": now, "include_history": true}));
    let d = date((e + tz).div_euclid(DAY) - r.i(0, 3));
    match r.i(0, 5) { 0 => t.c("export_csv", json!({ "now": now })), 1 => t.c("water_log", json!({"now": now, "date": d})), 2 => t.c("share_card", json!({"now": now, "date": d})), 3 => t.c("check_chug", json!({"now": now, "add_ml": 700})), 4 => t.c("log_water", json!({"now": now, "ml": r.i(1, 1200)})), _ => t.c("log_no_junk_ok", json!({ "now": now })) };
}

fn step(r: &mut R, t: &mut Run) {
    let max = if r.p(10.0) { 75 } else { 10 }; let c = cfg(r, max); let c = Cfg { lived: c.lived.min(max), ..c }; let k = *r.pick(&[0.5, 1.0, 2.0]); let mut acts = life(r, &c, k); acts.truncate(400);
    if r.p(10.0) { let n = inst(c.created.0, c.created.1); t.c("log_water", json!({"ml": 5, "now": n})); t.c("day_board_snapshot", json!({"now": n, "include_history": true})); t.c("prepare_sync", json!({"context": "acct", "limit": 5})); }
    let v = new_challenge(r, &c); t.c("create_challenge", json!({"challenge": v}));
    if r.p(70.0) { t.c("set_extra_enabled", json!({"now": inst(c.created.0, c.created.1), "id": "job_application", "enabled": true})); }
    let mut ids = vec![]; let mut ctx: Option<Value> = None; let mut saved: Option<String> = None; let mut start = c.start; let read_p = if acts.len() > 60 { 1.5 } else { 7.0 };
    for a in &acts {
        api(r, t, a, &mut ids);
        if r.p(2.0) { setting(r, t, a.e, a.tz, c.start); }
        if r.p(2.0) { t.reopen() }
        if r.p(read_p) { let e = a.e + r.i(0, 9000); reads(r, t, e, a.tz, start, true) }
        if r.p(1.5) { let p = t.c("prepare_sync", json!({"context": *r.pick(&["acct", "b"]), "limit": r.i(0, 500)}))["ok"].clone(); ctx = Some(p) }
        if ctx.is_some() && r.p(30.0) {
            let p = ctx.take().unwrap(); let acked: Vec<Value> = p["events"].as_array().unwrap().iter().filter(|_| r.p(90.0)).map(|e| e["uuid"].clone()).collect();
            let act = t.c("active_challenge", json!({})); let mut ev = vec![];
            if let Some(id) = act["ok"]["id"].as_str() { let c3 = Cfg { start: (a.e + a.tz).div_euclid(DAY) - 1, lived: 2, ..cfg(r, 1) }; let x = life(r, &c3, 1.0); ev = wire(r, &x, id).events; ev.truncate(12); }
            t.c("apply_sync_response", json!({"local_context": p["local_context"], "response": {"acked_uuids": acked, "config_json": if r.p(50.0) { p["config_json"].clone() } else { json!("{}") }, "winner_challenge_id": null, "events": ev, "new_last_server_seq": r.i(0, 99)}}));
        }
        if r.p(0.8) { if let Some(s) = t.c("export_json", json!({"now": inst(a.e, a.tz)}))["ok"].as_str() { saved = Some(s.to_owned()) } }
        if saved.is_some() && r.p(4.0) { if r.p(80.0) { t.c("reset_all_data", json!({})); } let s = saved.take().unwrap(); t.c("import_json", json!({"snapshot": s})); }
        if r.p(0.3) { let c4 = cfg(r, 5); start = c4.start; let v = new_challenge(r, &c4); t.c("create_challenge", json!({"challenge": v})); }
    }
    let (e, tz) = acts.last().map_or(c.created, |a| (a.e, a.tz)); let e = e + r.i(0, DAY); reads(r, t, e, tz, start, true);
}

const SPEC: &[(&str, &[&str])] = &[("active_challenge", &[]), ("create_challenge", &["challenge"]), ("update_presets", &["presets", "now"]), ("container_presets", &[]), ("set_extra_enabled", &["id", "enabled", "now"]), ("extra_defs", &[]), ("set_current_book", &["title", "now"]), ("set_water_goal", &["ml", "now"]),
    ("set_day_cutoff", &["minutes", "now"]), ("set_diet_description", &["desc", "now"]), ("set_waking_window", &["start_minutes", "end_minutes", "now"]), ("set_start_date", &["start_date", "now"]), ("log_water", &["ml", "now", "effective_date"]), ("log_water_adjustment", &["ml", "now", "effective_date"]),
    ("log_workout", &["duration_min", "outdoor", "note", "started_at", "now", "effective_date"]), ("log_reading", &["book_title", "pages", "now", "effective_date"]), ("log_diet_ok", &["now", "effective_date"]), ("log_no_junk_ok", &["now", "effective_date"]), ("log_photo_done", &["photo_ref", "now", "effective_date"]),
    ("log_extra_done", &["extra_id", "now", "effective_date"]), ("close_day", &["date", "now"]), ("revoke_event", &["event_uuid", "now"]), ("revoke_task", &["date", "task", "now"]), ("backfill_days", &["days", "now"]), ("day_state", &["date", "now"]), ("water_log", &["date", "now"]), ("today", &["now"]), ("summary", &["now"]),
    ("calendar", &["from_date", "to_date", "now"]), ("day_board_snapshot", &["now", "include_history"]), ("water_state", &["now"]), ("check_chug", &["now", "add_ml"]), ("share_card", &["date", "now"]), ("export_json", &["now"]), ("export_csv", &["now"]), ("import_json", &["snapshot"]), ("prepare_sync", &["context", "limit"]),
    ("apply_sync_response", &["local_context", "response"]), ("reset_all_data", &[]), ("log_water_idempotent", &["ml", "now"]), ("", &["now"])];
fn fuzz(r: &mut R, t: &mut Run) {
    let c = cfg(r, 5); if r.p(90.0) { let v = new_challenge(r, &c); t.c("create_challenge", json!({"challenge": v})); }
    let mut ids: Vec<String> = vec![]; let k = r.i(5, 40);
    for _ in 0..k {
        let (m, params) = *r.pick(SPEC); if m == "reset_all_data" && r.p(80.0) { continue }
        let bad = r.i(0, params.len() as i64 + 1); let e = c.created.0 + r.i(-DAY, 6 * DAY); let tz = c.created.1;
        let mut parts = vec![];
        for (i, p) in params.iter().enumerate() {
            let nast = i as i64 == bad;
            let v = match *p {
                "now" | "started_at" => if nast { nasty_instant(r) } else { inst(e, tz).to_string() },
                _ if nast && r.p(70.0) => nasty(r),
                "ml" => (if m == "log_water_adjustment" { -r.i(-2, 2000) } else { r.i(-2, 10_002) }).to_string(), "minutes" | "start_minutes" | "end_minutes" => r.i(-1, 1441).to_string(), "pages" | "duration_min" | "limit" | "add_ml" => r.i(-1, 60).to_string(),
                "enabled" | "outdoor" | "include_history" => r.p(50.0).to_string(), "id" | "extra_id" => json!(*r.pick(EXTRAS)).to_string(), "effective_date" => if r.p(60.0) { "null".into() } else { json!(date(c.start + r.i(-3, 80))).to_string() },
                "date" | "start_date" | "from_date" | "to_date" => json!(date(c.start + r.i(-3, 9))).to_string(), "event_uuid" => json!(if ids.is_empty() { "x".into() } else { r.pick(&ids).clone() }).to_string(),
                "task" => r.pick(&["\"Diet\"", "\"NoJunk\"", "\"Photo\"", "\"Reading\"", "{\"Extra\":{\"id\":\"job_application\"}}", "{\"Extra\":{}}", "\"Water\"", "{\"Diet\":null}", "{\"Diet\":1}"]).to_string(),
                "days" => { let b = backfill(r, c.start + 1); let mut s = json!([b]).to_string(); if r.p(30.0) { s = s.replace("true", &nasty(r)) } s }
                "presets" => presets(r).to_string(),
                "challenge" => { let mut v = new_challenge(r, &c); let keys: Vec<String> = v.as_object().unwrap().keys().cloned().collect(); let k = r.pick(&keys).clone(); v[&k] = json!("@@"); let n = nasty(r); v.to_string().replace("\"@@\"", &n) }
                "snapshot" => {
                    let x = nasty(r); let ch = challenge_json(r, &c, "c1").to_string(); let ev = format!("{{\"uuid\":\"u1\",\"logged_at_epoch\":5,\"tz_offset_secs\":0,\"kind\":\"water_add\",\"payload\":{{\"ml\":5,\"z\":{x}}}}}");
                    let s = match r.i(0, 4) { 0 => x, 1 => format!("{{\"export_schema_version\":{x},\"challenge\":{ch},\"events\":[]}}"), 2 => "[".repeat(*r.pick(&[10, 127, 128, 129, 5000])), _ => format!("{{\"export_schema_version\":1,\"challenge\":{ch},\"events\":[{ev}]}}") }; json!(s).to_string() }
                "local_context" => format!("{{\"context\":\"a\",\"reset_epoch\":{}}}", r.i(0, 1)),
                "response" => {
                    let x = nasty(r); let ev = json!({"uuid": uuid(r), "challenge_id": "c", "logged_at_epoch": 5, "tz_offset_secs": 0, "effective_date": null, "kind": "water_add", "payload_json": format!("{{\"ml\":5,\"z\":{x}}}"), "schema_version": 2});
                    let cj = *r.pick(&["{}", "null", "{\"challenge\":null}", "[]", "{\"presets\":{\"updated_at_epoch\":1,\"device_id\":\"d\",\"challenge_id\":\"zz\",\"presets\":[]}}", ""]);
                    format!("{{\"acked_uuids\":[\"q\"],\"config_json\":{},\"winner_challenge_id\":{},\"events\":[{ev}],\"new_last_server_seq\":{}}}", json!(cj), r.pick(&["null", "null", "\"w\"", "\"\""]), r.i(-1, 5)) }
                _ => { let s = text(r); if r.p(3.0) { json!(s.repeat(3000)).to_string() } else { json!(s).to_string() } }
            };
            if r.p(1.5) { continue } if r.p(1.0) { parts.push(format!("\"{p}\":null")) }
            parts.push(format!("\"{p}\":{v}"));
        }
        let mut s = format!("{{{}}}", parts.join(","));
        if r.p(2.0) { let mut n = r.i(0, s.len() as i64) as usize; while !s.is_char_boundary(n) { n -= 1 } s.truncate(n) } if r.p(1.0) { s.push_str(r.pick(&["x", " ", "\n", "{}", "\u{0}"])) } if r.p(0.5) { s.insert(0, '\u{feff}') }
        let o = t.call(m, &s);
        if let Ok(o) = serde_json::from_str::<Value>(&o) { if let Some(u) = o["ok"]["event_uuid"].as_str() { ids.push(u.to_owned()) } }
        if r.p(3.0) { t.reopen() }
    }
    let e = c.created.0 + 6 * DAY; reads(r, t, e, c.created.1, c.start, true);
}

/// Everything that is accepted must leave a store that can still be read. Extreme but well-formed input, one at a time.
fn poison(r: &mut R, t: &mut Run) {
    const X: &[i64] = &[0, 1, -1, 1 << 40, -(1 << 40), i64::MAX / 2, i64::MIN / 2, 8_210_266_876_799, 8_210_266_876_800, 8_210_298_412_799, 8_210_298_412_800, -8_334_601_228_800, -8_334_601_228_801, -8_334_632_764_800, i64::MAX - 1, i64::MIN + 1, i64::MAX - 2_147_483_648, 253_402_300_800, -62_167_219_201, -62_104_060_801, -62_104_060_800, -62_104_060_799, 253_339_228_799, 253_339_228_800, 253_339_228_801 - 86_400, -62_104_060_800 + 50_400, 253_339_228_799 - 86_400];
    const T: &[i64] = &[0, 0, 0, 1, -1, 2147483647, -2147483648, 86_400, -50_400];
    const D: &[&str] = &["0000-01-01", "9999-12-31", "9999-12-30", "0001-01-01", "2026-06-21", "2026-06-22"];
    let base = 1_782_057_600i64; let ok = |t: &mut Run, how: &str| { let o = t.c("day_board_snapshot", json!({"now": inst(base + 86_400, -14_400), "include_history": true})); let e = t.c("export_json", json!({"now": inst(base + 86_400, -14_400)}));
        let c = |v: &Value| v["err"]["code"].as_str().map(str::to_owned); let bad = c(&o).filter(|c| c != "no_active_challenge").or(c(&e).filter(|c| c != "no_active_challenge")); if let Some(b) = bad { t.frame("#poisoned", how, &b); false } else { true } };
    let weird_time = |r: &mut R| if r.p(50.0) { inst(*r.pick(X), *r.pick(T)) } else { inst(base + r.i(-DAY, 9 * DAY), -14_400) };
    let mk = |r: &mut R| { let st = if r.p(60.0) { "2026-06-21" } else { *r.pick(D) }; let len = if r.p(60.0) { 75 } else { *r.pick(&[1, 1000, 999]) }; let ws = r.i(0, 1439); json!({"ruleset": if r.p(80.0) {"flexible"} else {"purist"}, "start_date": st, "length_days": len, "day_cutoff_minutes": *r.pick(&[0, 240, 1439]), "waking_start_minutes": ws, "waking_end_minutes": r.i(ws + 1, 1440), "initial_water_goal_ml": *r.pick(&[1, 3785, 50_000]), "diet_description": null, "current_book": null, "created_at": if r.p(70.0) { inst(base, -14_400) } else { weird_time(r) }}) };
    let ch = "c-1"; let mut first = mk(r); if r.p(50.0) { first["created_at"] = inst(base, -14_400) }
    if r.p(50.0) { t.c("create_challenge", json!({"challenge": first})); if !ok(t, "create_challenge") { return } }
    for _ in 0..r.i(2, 14) {
        let act = t.c("active_challenge", json!({}))["ok"]["id"].as_str().unwrap_or(ch).to_owned(); let now = weird_time(r); let eff = if r.p(60.0) { Value::Null } else { json!(*r.pick(D)) };
        let flags = |r: &mut R| json!({"date": *r.pick(D), "water": true, "outdoor_workout": true, "second_workout": true, "reading": true, "diet": true, "no_junk": true, "photo": true, "extra_ids": []});
        let (m, a) = match r.i(0, 14) {
            0 => ("set_water_goal", json!({"ml": 5, "now": now})), 1 => ("set_day_cutoff", json!({"minutes": *r.pick(&[0, 1439]), "now": now})), 2 => ("close_day", json!({"date": *r.pick(D), "now": now})), 3 => ("backfill_days", json!({"days": [flags(r)], "now": now})),
            4 => ("log_water", json!({"ml": 5, "now": now, "effective_date": eff})), 5 => ("log_workout", json!({"duration_min": 45, "outdoor": true, "started_at": weird_time(r), "now": now, "effective_date": eff})), 6 => ("set_start_date", json!({"start_date": *r.pick(D), "now": now})), 7 => ("create_challenge", json!({"challenge": mk(r)})),
            8 => ("set_current_book", json!({"title": "t", "now": now})), 9 => { let u = t.c("log_diet_ok", json!({"now": inst(base, 0)})); ("revoke_event", json!({"event_uuid": u["ok"]["event_uuid"], "now": now})) }
            10 => { let mut c = mk(r); c["id"] = json!(if r.p(70.0) { act.clone() } else { "c-2".into() }); c["active"] = json!(r.p(80.0)); let stamp = *r.pick(&[i64::MAX, i64::MIN, 1 << 41, base * 2]); let cfg = json!({"challenge": {"updated_at_epoch": stamp, "device_id": "d", "challenge": c}, "presets": {"updated_at_epoch": stamp, "device_id": "d", "challenge_id": act, "presets": [{"id": "p", "name": "n", "ml": 5, "sort_order": *r.pick(&[i32::MAX, i32::MIN])}]}, "extras": {"updated_at_epoch": stamp, "device_id": "d", "challenge_id": act, "extras": [{"id": "job_application", "name": "j", "cadence": "daily", "enabled": true}]}});
                ("apply_sync_response", json!({"local_context": {"context": "a", "reset_epoch": 0}, "response": {"acked_uuids": [], "config_json": cfg.to_string(), "winner_challenge_id": if r.p(20.0) { json!("c-2") } else { Value::Null }, "events": [], "new_last_server_seq": *r.pick(&[0, i64::MAX])}})) }
            _ => { let (dz, fl) = (*r.pick(D), flags(r)); let (k, p) = r.pick(&[("water_add", json!({"ml": 5})), ("water_adjust", json!({"ml": -5})), ("workout", json!({"duration_min": 1, "outdoor": false, "note": null, "started_at": {"epoch_secs": i64::MIN, "tz_offset_secs": -5}})), ("reading", json!({"book_title": "", "pages": 10000})), ("diet_ok", json!(null)), ("no_junk_ok", json!([1])), ("photo_done", json!({})), ("photo_done", json!({"photo_ref": "x"})), ("extra_done", json!({"extra_id": ""})), ("extra_done", json!({})), ("day_closed", json!({"date": dz})), ("day_closed", json!({})), ("day_backfilled", json!({"date": "0000-01-01"})), ("day_backfilled", fl), ("goal_changed", json!({"water_goal_ml": 50000})), ("cutoff_changed", json!({"day_cutoff_minutes": 1439})), ("revoked", json!({"event_uuid": "x"})), ("revoked", json!({})), ("revoked", json!({"event_uuid": 5})), ("diet_ok", json!("s"))]).clone();
                let mut ev = vec![]; let id = uuid(r); let lt = now["epoch_secs"].clone(); ev.push(json!({"uuid": id, "challenge_id": act, "logged_at_epoch": lt, "tz_offset_secs": now["tz_offset_secs"], "effective_date": eff, "kind": k, "payload_json": p.to_string(), "schema_version": *r.pick(&[1, 2, 1000])}));
                if r.p(30.0) { ev.push(json!({"uuid": uuid(r), "challenge_id": act, "logged_at_epoch": base, "tz_offset_secs": 0, "effective_date": null, "kind": "revoked", "payload_json": json!({"event_uuid": id}).to_string(), "schema_version": 2})) }
                ("apply_sync_response", json!({"local_context": {"context": "a", "reset_epoch": 0}, "response": {"acked_uuids": [], "config_json": "{}", "winner_challenge_id": null, "events": ev, "new_last_server_seq": 1}})) }
        };
        let o = t.c(m, a.clone()); if o["err"] == Value::Null && !ok(t, &format!("{m} {a}")) { return }
    }
}

fn main() {
    let a: Vec<String> = std::env::args().collect(); let (mode, first, n) = (a[1].as_str(), a[2].parse::<u64>().unwrap(), a[3].parse::<u64>().unwrap());
    std::panic::set_hook(Box::new(|_| {}));
    drop(std::collections::HashMap::<u8, u8>::new()); drop(Session::open(None).unwrap()); // take this thread's hash keys before seeding
    let mut out = std::io::BufWriter::with_capacity(1 << 20, std::io::stdout().lock());
    let salt = match mode { "bulk" => 0, "step" => 1u64 << 60, "fuzz" => 2u64 << 60, "poison" => 4u64 << 60, "swift" => 3u64 << 60, _ => panic!("mode") };
    for seed in first..first + n {
        RNG.store(seed.wrapping_mul(2654435761) & 0xffff_ffff, Ordering::Relaxed);
        let mut r = R((seed ^ salt).wrapping_mul(0xD1342543DE82EF95)); let mut t = Run { s: Session::open(None).unwrap(), buf: Vec::with_capacity(1 << 16), n: 0 };
        match mode { "bulk" => bulk(&mut r, &mut t), "step" => step(&mut r, &mut t), "poison" => poison(&mut r, &mut t), "swift" => swift(&mut r, &mut t), _ => fuzz(&mut r, &mut t) }
        out.write_all(&(t.buf.len() as u32).to_le_bytes()).unwrap(); out.write_all(&t.n.to_le_bytes()).unwrap(); out.write_all(&seed.to_le_bytes()).unwrap(); out.write_all(&t.buf).unwrap();
    }
    out.flush().unwrap();
}
