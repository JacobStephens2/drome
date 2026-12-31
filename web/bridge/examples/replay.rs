//! The native side of web/test/core/replay.mjs: one call per line on stdin
//! (`method<TAB>json`), one answer per line on stdout. `!image` saves the store
//! to bytes and carries on from those bytes, as the browser does.

use std::io::{BufRead, Write};

use drome_web::Session;

fn main() {
    let mut session = Session::open(None).expect("open");
    let mut out = std::io::stdout().lock();
    for line in std::io::stdin().lock().lines() {
        let line = line.expect("stdin");
        let answer = if line == "!image" {
            let image = session.image().expect("image");
            session = Session::open(Some(&image)).expect("reopen");
            image.len().to_string()
        } else {
            let (method, args) = line.split_once('\t').expect("method<TAB>json");
            session.call(method, args)
        };
        writeln!(out, "{answer}").expect("stdout");
        out.flush().expect("stdout");
    }
}
