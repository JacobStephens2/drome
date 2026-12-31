//! The iPhone's core as a process: one JSON line in ({"m","a"} or {"open": base64 image}), one answer line out.
use drome_web::Session;
use serde_json::{json, Value};
use std::io::{BufRead, Write};
fn main() {
    let mut s = Session::open(None).unwrap();
    for line in std::io::stdin().lock().lines() {
        let v: Value = serde_json::from_str(&line.unwrap()).unwrap();
        let out = if let Some(file) = v["open"].as_str() {
            match Session::open(Some(&std::fs::read(file).unwrap())) { Ok(o) => { s = o; json!({"ok": null}).to_string() } Err(e) => json!({"err": {"code": "open", "message": e.to_string()}}).to_string() }
        } else if let Some(file) = v["save"].as_str() { std::fs::write(file, s.image().unwrap()).unwrap(); json!({"ok": null}).to_string()
        } else { s.call(v["m"].as_str().unwrap(), &v["a"].to_string()) };
        println!("{out}"); std::io::stdout().flush().unwrap();
    }
}
