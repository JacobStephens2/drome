//! Random lives. Everything here is deterministic in the seed.
use serde_json::{json, Value};

pub struct R(pub u64);
impl R {
    pub fn u(&mut self) -> u64 { self.0 = self.0.wrapping_add(0x9E3779B97F4A7C15); let mut z = self.0; z = (z ^ (z >> 30)).wrapping_mul(0xBF58476D1CE4E5B9); z = (z ^ (z >> 27)).wrapping_mul(0x94D049BB133111EB); z ^ (z >> 31) }
    /// inclusive range
    pub fn i(&mut self, a: i64, b: i64) -> i64 { a + (self.u() % ((b - a + 1) as u64)) as i64 }
    pub fn p(&mut self, percent: f64) -> bool { (self.u() >> 11) as f64 / (1u64 << 53) as f64 * 100.0 < percent }
    pub fn pick<'a, T>(&mut self, v: &'a [T]) -> &'a T { &v[(self.u() % v.len() as u64) as usize] }
}

pub const DAY: i64 = 86_400;
pub fn days(y: i64, m: i64, d: i64) -> i64 { let y = if m <= 2 { y - 1 } else { y }; let era = y.div_euclid(400); let yoe = y - era * 400; let doy = (153 * (m + if m > 2 { -3 } else { 9 }) + 2) / 5 + d - 1; era * 146097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719468 }
pub fn ymd(z: i64) -> (i64, i64, i64) { let z = z + 719468; let era = z.div_euclid(146097); let doe = z - era * 146097; let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365; let doy = doe - (365 * yoe + yoe / 4 - yoe / 100); let mp = (5 * doy + 2) / 153; let m = if mp < 10 { mp + 3 } else { mp - 9 }; (yoe + era * 400 + if m <= 2 { 1 } else { 0 }, m, doy - (153 * mp + 2) / 5 + 1) }
pub fn date(z: i64) -> String { let (y, m, d) = ymd(z); format!("{y:04}-{m:02}-{d:02}") }
/// weekday 0 = Sunday
fn wd(z: i64) -> i64 { (z + 4).rem_euclid(7) }
fn nth_sun(y: i64, m: i64, n: i64) -> i64 { let f = days(y, m, 1); f + (7 - wd(f)) % 7 + 7 * (n - 1) }
fn last_sun(y: i64, m: i64) -> i64 { let l = if m == 12 { days(y + 1, 1, 1) } else { days(y, m + 1, 1) } - 1; l - wd(l) }

#[derive(Clone, Copy)]
pub enum Dst { No, Us, Eu, Au(i64) }
/// standard offset seconds + rule
pub const ZONES: &[(i64, Dst)] = &[
    (-18000, Dst::Us), (-28800, Dst::Us), (-12600, Dst::Us), (0, Dst::Eu), (3600, Dst::Eu), (7200, Dst::Eu),
    (19800, Dst::No), (20700, Dst::No), (12600, Dst::No), (34200, Dst::No), (34200, Dst::Au(3600)), (36000, Dst::Au(3600)),
    (37800, Dst::Au(1800)), (45900, Dst::Au(3600)), (46800, Dst::No), (50400, Dst::No), (-36000, Dst::No), (-43200, Dst::No),
    (31500, Dst::No), (-10800, Dst::No), (32400, Dst::No),
];
pub fn offset(z: usize, epoch: i64) -> i64 {
    let (std, rule) = ZONES[z];
    let y = ymd((epoch + std).div_euclid(DAY)).0;
    match rule {
        Dst::No => std,
        Dst::Us => if epoch >= nth_sun(y, 3, 2) * DAY + 7200 - std && epoch < nth_sun(y, 11, 1) * DAY + 3600 - std { std + 3600 } else { std },
        Dst::Eu => if epoch >= last_sun(y, 3) * DAY + 3600 && epoch < last_sun(y, 10) * DAY + 3600 { std + 3600 } else { std },
        Dst::Au(save) => if epoch >= nth_sun(y, 10, 1) * DAY + 7200 - std || epoch < nth_sun(y, 4, 1) * DAY + 10800 - std - save { std + save } else { std },
    }
}
/// the instant whose wall clock reads `wall` in zone z (one of them on a fold)
pub fn at_wall(z: usize, wall: i64) -> i64 { let g = wall - offset(z, wall - ZONES[z].0); wall - offset(z, g) }

pub fn inst(e: i64, tz: i64) -> Value { json!({"epoch_secs": e, "tz_offset_secs": tz}) }

pub const NOTES: &[&str] = &["", "easy", "💧🐪 walk", "line\nbreak \"quoted\" \\ back", "עברית \u{202e}rtl", "é vs é", "\u{0}nul\u{1f}", "</script><b>", "\u{feff}bom", "'; DROP TABLE events;--", "𝒳𝓎𝓏", "\u{2028}sep\u{2029}"];
pub fn text(r: &mut R) -> String { if r.p(3.0) { "x💧".repeat(r.i(1, 300) as usize) } else { r.pick(NOTES).to_string() } }
pub fn uuid(r: &mut R) -> String { let (a, b) = (r.u(), r.u()); format!("{:08x}-{:04x}-4{:03x}-{:04x}-{:012x}", a >> 32, (a >> 16) & 0xffff, a & 0xfff, 0x8000 | (b >> 50), b & 0xffff_ffff_ffff) }

/// One thing the person does.
#[derive(Clone, Debug)]
pub struct Act { pub e: i64, pub tz: i64, pub eff: Option<String>, pub kind: &'static str, pub p: Value }

pub struct Cfg { pub start: i64, pub len: i64, pub cutoff: i64, pub ws: i64, pub we: i64, pub goal: i64, pub purist: bool, pub zone: usize, pub lived: i64, pub created: (i64, i64) }

pub fn cfg(r: &mut R, max_days: i64) -> Cfg {
    let y = r.i(2023, 2031);
    // half of all lives cross a clock change
    let around = [days(y, 3, 10), days(y, 11, 1), days(y, 3, 28), days(y, 10, 26), days(y, 4, 3), days(y, 10, 3), days(y, 12, 20), days(y, 2, 20)];
    let lived = if r.p(8.0) { r.i(60, 90) } else { r.i(1, max_days) };
    let start = if r.p(60.0) { *r.pick(&around) - r.i(0, lived) } else { days(y, 1, 1) + r.i(0, 365) };
    let zone = r.i(0, ZONES.len() as i64 - 1) as usize;
    let cutoff = if r.p(60.0) { 240 } else { *r.pick(&[0, 1, 30, 60, 120, 180, 300, 359, 720, 1080, 1438, 1439]) };
    let (ws, we) = if r.p(70.0) { (420, 1320) } else { let a = r.i(0, 1300); (a, r.i(a + 1, 1440)) };
    let c0 = at_wall(zone, (start + if r.p(80.0) { 0 } else { r.i(-5, 20) }) * DAY + r.i(0, DAY - 1));
    Cfg { start, len: if r.p(75.0) { 75 } else { r.i(1, 100) }, cutoff, ws, we, goal: if r.p(60.0) { 3785 } else { r.i(1, 9000) }, purist: r.p(8.0), zone, lived, created: (c0, offset(zone, c0)) }
}
pub fn new_challenge(r: &mut R, c: &Cfg) -> Value {
    json!({"ruleset": if c.purist {"purist"} else {"flexible"}, "start_date": date(c.start), "length_days": c.len, "day_cutoff_minutes": c.cutoff, "waking_start_minutes": c.ws, "waking_end_minutes": c.we,
        "initial_water_goal_ml": c.goal, "diet_description": if r.p(50.0) { Value::Null } else { json!(text(r)) }, "current_book": if r.p(50.0) { Value::Null } else { json!(text(r)) }, "created_at": inst(c.created.0, c.created.1)})
}

pub const EXTRAS: &[&str] = &["job_application", "stretch", "ünï💧"];

/// Whole life, roughly in time order.
pub fn life(r: &mut R, c: &Cfg, density: f64) -> Vec<Act> {
    let mut out: Vec<Act> = vec![];
    let mut zone = c.zone;
    let (mut goal, mut cutoff) = (c.goal, c.cutoff);
    let steady = r.p(50.0); // completes most days
    let sloppy = r.p(15.0); // wild clock
    let mut skew = 0i64;
    for d in c.start - (if r.p(10.0) { 2 } else { 0 })..c.start + c.lived {
        if r.p(2.5) { zone = r.i(0, ZONES.len() as i64 - 1) as usize }
        if r.p(1.0) { skew = if r.p(50.0) { 0 } else { r.i(-3 * DAY, 3 * DAY) } }
        if sloppy && r.p(10.0) { skew = r.i(-40, 40) * 1800 }
        let mut n: Vec<(&'static str, Value)> = vec![];
        let good = r.p(if steady { 88.0 } else { 25.0 });
        if good {
            let target = goal + *r.pick(&[0, -14, -15, -15, -16, 1, 200]);
            let k = r.i(1, 5); let mut left = target.clamp(1, 60_000);
            for i in 0..k {
                let ml = if i == k - 1 { left } else { r.i(1, (left / 2).max(1)) };
                for part in 0..=(ml - 1) / 10_000 { n.push(("water_add", json!({"ml": (ml - part * 10_000).min(10_000)}))) }
                left -= ml; if left <= 0 { break }
            }
            let w = r.i(2, 3); let o = r.i(0, w - 1);
            for i in 0..w { n.push(("workout", workout(r, i == o, d, zone))) }
            let pages = *r.pick(&[10, 10, 11, 9, 25]);
            if r.p(30.0) { n.push(("reading", json!({"book_title": text(r), "pages": 4}))); n.push(("reading", json!({"book_title": "b", "pages": pages - 4}))) } else { n.push(("reading", json!({"book_title": text(r), "pages": pages}))) }
            n.push(("diet_ok", json!({}))); if r.p(96.0) { n.push(("no_junk_ok", json!({}))) }
            n.push(("photo_done", json!({"photo_ref": if r.p(50.0) { json!(format!("p{}.jpg", r.i(0, 99))) } else { Value::Null }})));
        }
        let more = (density * r.i(0, 6) as f64) as i64;
        for _ in 0..more {
            let y = if r.p(70.0) { d - 1 } else { d + r.i(-9, 3) };
            n.push(match r.i(0, 99) {
                0..=24 => ("water_add", json!({"ml": *r.pick(&[1, 250, 473, 500, 946, 1000, 1001, 3785, 10_000])})),
                25..=34 => ("water_adjust", json!({"ml": -*r.pick(&[1, 100, 473, 946, 2000, 10_000])})),
                35..=42 => ("workout", { let o = r.p(50.0); workout(r, o, d, zone) }),
                43..=48 => ("reading", json!({"book_title": text(r), "pages": *r.pick(&[1, 5, 9, 10, 10_000])})),
                49..=52 => ("diet_ok", json!({})), 53..=56 => ("no_junk_ok", json!({})),
                57..=61 => ("photo_done", json!({"photo_ref": r.pick(&[json!("a.jpg"), Value::Null, json!("🐪")]).clone()})),
                62..=68 => ("extra_done", json!({"extra_id": *r.pick(EXTRAS)})),
                69..=76 => ("day_closed", json!({"date": date(if r.p(80.0) { d } else { y })})),
                77..=80 => ("goal_changed", { goal = *r.pick(&[3785, 2000, 3000, 1, 1500, 50_000, 3784, 3800]); json!({"water_goal_ml": goal}) }),
                81..=83 => ("cutoff_changed", { cutoff = *r.pick(&[240, 0, 60, 180, 300, 600, 1439]); json!({"day_cutoff_minutes": cutoff}) }),
                84..=89 => ("day_backfilled", backfill(r, y)),
                _ => ("revoke", json!(null)),
            });
        }
        for (kind, p) in n {
            let late = r.p(12.0);
            let wall = (d * DAY) + if late { DAY + cutoff * 60 + *r.pick(&[-1, 0, 1, -60, 59, 60, -3600, -1800, -7200]) }
                else if r.p(10.0) { r.i(0, DAY - 1) } else { r.i(c.ws * 60, c.we * 60) };
            let e = at_wall(zone, wall) + skew;
            // sometimes the very same second as the thing before (ties)
            let (e, tz) = match out.last() { Some(l) if r.p(8.0) => (l.e, l.tz), Some(l) if r.p(6.0) => (l.e + r.i(1, 3600), l.tz), _ => (e, offset(zone, e)) };
            let retro = !matches!(kind, "day_closed" | "revoke" | "cutoff_changed" | "day_backfilled") && r.p(if kind == "goal_changed" { 3.0 } else { 9.0 });
            let eff = if retro { Some(date(if r.p(70.0) { d - 1 } else { d + r.i(-12, 5) })) } else { None };
            out.push(Act { e, tz, eff, kind, p });
        }
    }
    if !sloppy || r.p(50.0) { out.sort_by_key(|a| a.e) }
    out
}
pub fn workout(r: &mut R, outdoor: bool, d: i64, zone: usize) -> Value {
    let s = at_wall(zone, d * DAY + r.i(5, 20) * 3600);
    json!({"duration_min": *r.pick(&[45, 45, 60, 44, 1, 1440, 90]), "outdoor": outdoor, "note": if r.p(70.0) { Value::Null } else { json!(text(r)) },
        "started_at": if r.p(60.0) { Value::Null } else { inst(s, offset(zone, s)) }})
}
pub fn backfill(r: &mut R, d: i64) -> Value {
    let all = r.p(60.0);
    let mut b = || json!(all || r.p(60.0));
    let mut v = json!({"date": date(d), "water": b(), "outdoor_workout": b(), "second_workout": b(), "reading": b(), "diet": b(), "no_junk": b(), "photo": b(), "extra_ids": []});
    let mut x = vec![]; for id in EXTRAS { if r.p(20.0) { x.push(json!(id)) } } if r.p(3.0) { x.push(json!("job_application")) }
    v["extra_ids"] = json!(x);
    v
}

// ---- nasty input ----------------------------------------------------------
pub fn nasty(r: &mut R) -> String { // raw JSON text of a value
    r.pick(&["null", "true", "false", "-1", "0", "1", "1.5", "1.0", "1e2", "1e308", "1e400", "-0", "-0.0", "9223372036854775807", "9223372036854775808", "-9223372036854775808", "-9223372036854775809", "18446744073709551616",
        "4294967296", "4294967295", "2147483648", "-2147483649", "65536", "\"\"", "\" \"", "\"\\u0000\"", "\"\\ud800\"", "\"\\ud83d\\udca7\"", "\"💧\"", "\"\u{202e}abc\"", "\"2026-02-30\"", "\"2026-2-3\"", "\"0000-01-01\"", "\"9999-12-31\"",
        "\"+2026-1-1\"", "\"2024-02-29\"", "\"2025-02-29\"", "\"２０２６-01-01\"", "\"2026-01-01 \"", "[]", "{}", "[1,2]", "[[[[[[[[]]]]]]]]", "{\"a\":{\"b\":null}}", "\"NaN\"", "0.1", "3.0000000000000004", "123456789012345678901234567890"]).to_string()
}
pub fn nasty_instant(r: &mut R) -> String {
    let e = *r.pick(&[i64::MAX, i64::MIN, 0, -1, 1 << 40, -(1 << 40), 8_210_266_876_799, 8_210_298_412_800, -8_334_601_228_800, 253_402_300_799, 253_402_300_800, -62_167_219_200, -62_167_219_201, 1_782_000_000]);
    let t = *r.pick(&[0i64, 1, -1, 2147483647, -2147483648, 86_400, -86_400, 50_400, 2147483648]);
    if r.p(15.0) { nasty(r) } else { format!("{{\"epoch_secs\":{e},\"tz_offset_secs\":{t}}}") }
}
