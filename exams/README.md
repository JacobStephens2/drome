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
| Issue 47, WebKit | 8626715 | `tabs 41 25`: 25 rounds, 600 pours, 0 failures. `STORAGE=1 kill.mjs`, seeds 1 and 2: 100 kills, 644 logs, none wrongly called unsaved, 0 failures. `restart.mjs`: 22 rounds, back by itself in about 0.6 s, both messages about a lost tap true |
| 75 days + sync + storage wipe, WebKit | 8626715 (seed 21); just before it (seeds 4, 15, 16) | 4 full runs, 0 failures |

### Final version, `48d630c` (issue 48)

Everything below ran on one and the same build. Raw lines: `storage/results-48d630c.jsonl`.

| Exam | Chromium | Firefox | WebKit |
|---|---|---|---|
| 75 days offline, then sync and storage wipe (seed 41) | 0 failures | 0 failures | 0 failures |
| Browser killed: 100 while logging, 40 while starting over | 0 lost | 0 lost | 0 lost, 1 driver dropout |
| Guest account, 60 rounds of cuts, kills, failed reads and lost storage | 0 failures | 0 failures | 0 failures |
| Reload 120, dropped connection 60, full quota 60, full disk 30, silent storage 8, two tabs 25 | 0 failures | 0 failures | 0 failures |
| Two real tabs, 25 rounds | 0 failures | | |
| Storage process killed, 100 | | | 0 failures |
| Storage process killed while opening, 20 (`boot.mjs`) | | | the day came back in 19, twice after tapping "Try again"; once the kill came before any of Drome had arrived |

- Chrome 153 on GitHub: [20,125 kills](https://github.com/JacobStephens2/drome/actions/runs/53268633665), 85 wiped databases, 0 days lost. The two versions before it: [19,966](https://github.com/JacobStephens2/drome/actions/runs/53261763749) and [19,603](https://github.com/JacobStephens2/drome/actions/runs/53264020243), 181 wiped, 0 lost.
- Rules: 83,000 new histories with 970,000 calls, 0 differences from the native core. Run on `a59e8ae`, whose core is the same file byte for byte.

What these runs found:

- App, fixed in `a59e8ae`: storage that restarted while Drome was opening left a screen whose "Try again" could not work.
- App, fixed in `48d630c`: with a full disk, Chromium users waited five seconds for a message that did not name the cause.
- Exam: `guest.mjs` took "Never backed up" for "Backed up", and used the message for storage that is gone for good on reads that fail once.
- Exam: `person.js` expected "Un-mark" to go away for the outdoor slot. With a second outdoor workout it stays, as on the iPhone.
- Exam: in `fuzz` the tester's own model disagreed 4 times in 3,000 garbled histories, where both cores agree: it does not read `{"Diet": null}` as Diet, and it loses track of the challenge after a garbled sync answer.
- Not explained: after a full disk, a Chromium tab can stop loading anything of the app's, about once in 200 rounds. It was as frequent before these fixes (2 in 442 rounds on `54d7913`, 2 in 470 on `48d630c`). The server is never asked for the page, a time limit in the service worker did not help, and a new tab loads.
- WebKit's driver drops out with no Drome at all: 2 of 140 openings of a bare page (`control.mjs`).

`results*` files hold the raw lines. Notes for reading them:

- The 836 kills on 41cd248 missed a real loss, because they used Chrome 159. Chrome 153 deletes its
  database after some kills (issue #46). To hunt with another version: `CHROME=/path/to/chrome-headless-shell node exams/hunt/hunt.mjs …`.
- WebKit's "Session terminated without a reply" is the driver dropping out, on old versions too.
- `trouble.mjs` used to wait for good when the "Day 1 done" screen came up over the sheet it was
  using. It now puts that screen away and goes on.
- Firefox `reload`, seed 41, round 114 was the test's own fault: it stopped listening before
  the page was gone. Fixed; 240 further rounds were clean.
- WebKit `tabs` stopped in its first round, and that was the app. WebKit freezes a page that is left
  in the middle of a save with its transaction open, and then no page of the site gets an answer
  from storage. `storage/leave.mjs` shows it without any Drome code: `plain` sticks, `abort` does not.
  Two frames or two tabs by themselves are fine (`locks.mjs`, `pair.mjs`).
- One case of that is left, and no page can prevent it: being left in the instant it creates its
  database. Closing the tab cures it.
- WebKit seed 2 "stopped" after the storage wipe: this WebKitGTK launcher keeps no cookies when
  closed (`days/cookie.mjs`), so there the page is reopened without closing the browser.
- WebKit seed 4 hung on day 38 or later with the browser process idle. That fits the same fault (the
  run reopens the app by leaving its page), but the hang itself was never caught in the act. Seed 4
  and three more seeds now finish.
