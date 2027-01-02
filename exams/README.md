# Exams for the browser app

Tests written by someone who did not build the app, kept away from the people who did.
They stay on this branch so that `claude/big-bets-4sge7o` does not carry them. To test
newer code, merge that branch into this one.

| Folder | Question | Run |
|---|---|---|
| `rules/` | Does the browser core answer exactly like the native one? | `rules/snap.sh HEAD`, then `rules/all.sh 2` |
| `storage/` | Is a log the screen showed ever lost, doubled or changed? | `storage/build.sh HEAD`, then `storage/kills.sh 1 1` and `storage/troubles.sh 1` |
| `days/` | 75 days offline, then sync with an iPhone core and a second browser | `days/lives.sh 1 chromium firefox webkit` |
| `server/` | Floods, odd input, and rolling the server back and forward | see the first lines of each script |
| `try-page/` | Source of the owner's "Try Drome in the browser" page | `node web/build.mjs --single --out exams/try0`, then `mkpage.py` |

Set up once, from the repository root (root user, Ubuntu 24.04):

    (cd web && npm ci)
    exams/browsers/setup.sh                                  # Firefox and WebKitGTK
    exams/rules/snap.sh HEAD                                 # pins the core; needs Rust and wasm-bindgen 0.2.132 only if the committed core is stale
    (cd exams/days/phone && cargo build --release)           # the iPhone's core as a program
    (cd server && cargo build --release -p drome-server)
    mkdir -p exams/rules/out exams/days/lives

`server/` was last run from the reviewer's own folders and still expects the server
programs at the paths in its first lines. The other folders were run from here.

## Results so far

| Exam | Version | Result |
|---|---|---|
| Rules | 1600403 (core unchanged since) | 2.1 million histories, 10 million calls, 0 differences; all 8 planted faults caught |
| Browser killed | 41cd248 | 836 kills, 5,300 acknowledged logs, 0 lost, doubled or damaged |
| Browser killed, with the second copy | 54d7913 | Chromium 130, WebKit 140, Firefox 40: 0 lost, doubled or damaged |
| Chrome 153 killed on GitHub (`hunt/`) | 54d7913 | [run 1](https://github.com/JacobStephens2/drome/actions/runs/53241867857) and [run 2](https://github.com/JacobStephens2/drome/actions/runs/53243473859): 34,695 kills, Chrome threw its database away 150 times, 0 days lost |
| Storage faults, with the second copy | 54d7913 | reload, dropped connection and full disk in three engines: nothing lost |
| Storage faults | 41cd248 | reload, dropped connection, full disk and silent storage: nothing lost |
| WebKit's storage process killed alone | 41cd248 | 100 rounds, 3 mismatches: a log the app said had failed was in fact saved |
| 75 days + sync + storage wipe | 41cd248, 6db1064 | Chromium and Firefox twice, WebKit once: every device ends equal. WebKit's storage-wipe step still has to be run with the corrected script |

`results*` files hold the raw lines. Notes for reading them:

- The 836 kills on 41cd248 missed a real loss, because they used Chrome 159. Chrome 153 deletes its
  database after some kills (issue #46). To hunt with another version: `CHROME=/path/to/chrome-headless-shell node exams/hunt/hunt.mjs …`.
- WebKit's "Session terminated without a reply" is the driver dropping out, on old versions too.
- `trouble.mjs` used to wait for good when the "Day 1 done" screen came up over the sheet it was
  using. It now puts that screen away and goes on.
- Firefox `reload`, seed 41, round 114 was the test's own fault: it stopped listening before
  the page was gone. Fixed; 240 further rounds were clean.
- WebKit `tabs` stopped in its first round. The driver opens both tabs in one window. Not explained.
- WebKit seed 2 "stopped" after the storage wipe: this WebKitGTK launcher keeps no cookies when
  closed (`days/cookie.mjs`), so there the page is reopened without closing the browser.
- WebKit seed 4 hung on day 38 or later with the browser process idle. 180 plain reopenings
  (`days/reopen.mjs`) did not repeat it. Not explained.
