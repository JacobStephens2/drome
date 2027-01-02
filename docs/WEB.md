# Drome in the browser: architecture and contracts

Binding for `web/`, for the web routes in `server/`, and for `deploy/web/app`, `deploy/web/j`
and `deploy/web/lent`. Companion to ARCHITECTURE.md and PHASE2.md, which stay binding. If code
and this doc disagree, bring the code back to the doc or change the doc in the same commit.

**The promise:** a friend taps a link and is on Day 1 within ten seconds, on any phone or
laptop, with no store, no install and no account.

## Layout

```
web/
  bridge/            Rust crate `drome-web`: drome-core behind one JSON `call`, for wasm32
                     (its own Cargo workspace, so the server image never needs it)
  build.mjs          bundles src/ + the wasm into deploy/web (hashed names, service worker)
  src/main.tsx       boot: open the store, pick Join / Onboarding / App
  src/core/          bridge.ts (typed core API), types.ts, store.ts (durable storage), clock.ts
  src/model.ts       app state and intents, the web twin of ios/Drome/AppModel.swift
  src/photos.ts      progress photos, in this browser only
  src/net/           api.ts, session.ts, sync.ts, groups.ts
  src/ui/            shared parts: Sheet, Dialog, Button, Jerome …
  src/views/         one file (+ one .css) per iOS view, same names
  src/seasons/       season text (JSON) and its views
  test/              unit and browser tests
deploy/web/app/      BUILT output, committed: the host only serves files from deploy/web
deploy/web/j/        the invite page (built): drome.day/j/#CODE
```

The built files are committed because `drome-deploy` copies `deploy/web` out of the repository
at the deployed commit and nothing else. `web-ci` rebuilds and fails if they are stale.

## Core in the browser

- One rules engine. The browser runs `drome-core` compiled to `wasm32-unknown-unknown`; no day,
  streak, pacing or attribution logic is written in TypeScript.
- `bridge` exposes `Session::call(method, args_json) -> json`. The same dispatcher compiles
  natively, so any script of calls can be replayed on both and compared byte for byte.
- `now` is a `LocalInstant` captured in `src/core/clock.ts` and nowhere else.

## Durable storage (the hardest promise: no log is ever lost)

- SQLite lives in memory. Its full image (about 160 KB after 75 days) is one record in
  IndexedDB (`drome` / store `kv`, key `image`), next to `rev`.
- **Every write is one IndexedDB read-write transaction**, opened with `durability: 'strict'`:
  read `rev`; if another tab has moved it, reload the image; run the core call; put the new
  image and `rev + 1`. The UI changes only after the transaction's `complete` event. A tab
  killed at any instant therefore has either the whole log or none of it, and two tabs cannot
  overwrite each other.
- If a transaction fails, the in-memory store is thrown away, reopened from IndexedDB and the
  call retried. If it still fails the user sees "That didn't save".
- One earlier image per day is kept (`image.prev`), used only if the current one will not open.
- **A second copy (`core/copy.ts`).** Chrome 153 can lose the whole database: killed in the
  middle of a save, it goes on writing after the torn record, and two openings later it calls
  the file corrupt and starts an empty one. Nobody is told. (Chrome 159 does not.) So each image,
  the settings and every picture are also written to Cache Storage (`days-copy`), which has files
  of its own. `write` settles after both. If the copy fails or takes over 4 seconds, the save
  stands without it and the next opening brings the copy level.
- The key `line` names this history and is there from the first change on. No `line` where there
  was one means that the browser lost the database: that is an error, never "no days". At the next
  look the copy is put back, if it is ahead and of the same line. Pictures follow one at a time.
- **Nothing stays open in a page that is left.** Safari freezes such a page for the Back button
  with its transactions open, and then no page of the site can use storage until the frozen one is
  dropped. So every transaction starts with `begin`, a save ends with `commit()`, and `pagehide`
  aborts the rest. What was aborted is tried again if the person comes back.
  One case is left, and no page can prevent it: being left in the instant the database itself is
  made. The next page then says it did not load, instead of starting an app that saves nothing.
  Closing the tab cures it.
- **Safari can restart its storage** behind an open page, which can then never save again
  ("Connection to Indexed Database server lost"). The page reloads itself: at once when nobody is
  busy, otherwise at the next save, and also when it happens while Drome is opening. A tap that was under way is looked up afterwards by its write
  id, and only if it is missing does a message say so.
- A save is tried again for 5 seconds. If storage is still away after that, the message says that
  Drome can't tell, never that nothing was changed. With a full disk it stops after three tries
  and says so. Chromium closes the storage then, and gives the reason only when it is opened again.
- `navigator.storage.persist()` is asked for after the first log.
- **Safari can clear a site's storage after seven days without a visit.** Two defences:
  1. Joining a group, or tapping "Keep my days safe", makes a guest account: a random key, no
     email, no name. Days sync to it. The server also sets that key as an HttpOnly first-party
     cookie, which Safari does not clear on that schedule. Opening Drome with empty storage
     calls `/v1/auth/guest/recover`, and the days come back by themselves.
  2. Adding an email makes the same account reachable from any device.
  Installed to the Home Screen, a site is exempt from the clearing.
- Someone who starts alone stays local-only until they choose otherwise. They are offered
  "Keep my days safe" after finishing their first day, and once more on day 3.

## Server additions

All JSON, all under `/v1`, same auth and error shape as PHASE2.md.

| Route | Auth | Does |
|---|---|---|
| `GET /v1/web/config` | none | `{group_pass:{enabled, price_cents, currency, free_members, max_members}, seasons:[{id, name, start_date, length_days, open}]}` |
| `POST /v1/invites {code}` | none | `{group_name, organizer_name, member_count, season, start_date, full}`; 404 when unknown. Counts one link open. The code is in the body because a path is written to the access log |
| `POST /v1/auth/guest {guest_key}` | none | get-or-create the guest account for this key, returns the usual session, sets the cookie |
| `POST /v1/auth/guest/recover` | cookie | session plus `guest_key` and `email` (or null), or 204 when there is nothing to recover |
| `POST /v1/auth/guest/forget` | none | clears the cookie. This and `recover` need `content-type: application/json` (415 `json_required` otherwise): a form on another site can't send it |
| `POST /v1/account/email {email, code}` | bearer | attach a proven email to this account. 409 `identity_already_linked` leaves the code unspent, so the client can offer `/v1/auth/email/verify` with it |
| `POST /v1/account/absorb-guest {guest_key}` | bearer | moves the guest's places in groups, places in line and organizer roles to this account, then deletes the guest account. 204; 404 when the key opens nothing (also after an earlier success); 409 `same_account` or `not_a_guest` (it has its own sign-in). Days are not moved: the client does that |
| `POST /v1/groups {name, display_name, season?, start_date?, can_wait?}` | bearer | as before; list, detail and join responses also carry `season`, `start_date` |
| `POST /v1/groups/join {invite_code, display_name, can_wait?}` | bearer | response adds `status: "member" \| "waiting"`. Without `can_wait: true` a full group answers 409 `group_full` and nothing is stored |
| `GET /v1/groups/:id` | member | adds `is_organizer`, `pass: {active, needed, waiting_count}` |
| `POST /v1/groups/:id/pass/checkout` | organizer | `{url}` of a Stripe Checkout page. While one is open for the group, that same page |
| `POST /v1/stripe/webhook` | signature | marks the pass paid; idempotent |
| `POST /v1/count {event, seconds?}` | none | adds one to a daily total. Fixed list of names, no identifier stored or logged |
| `POST /v1/sync` | bearer | accepts optional `replace_challenge_id`: starting a new challenge on purpose replaces the account's active one. 409 `too_many_events` or `too_many_challenges` at the limits below |

- **Guest keys** are 32 random bytes, base64url, stored hashed. The cookie is
  `drome_guest`, `HttpOnly; Secure; SameSite=Strict; Path=/v1/auth/guest; Max-Age=34560000`.
  Guests do not trigger the new-account email.
- **Group pass.** One payment by the organizer covers the whole group for good. Without it a
  group holds `free_members` (5). Nobody is ever stopped from starting: the sixth person is on
  Day 1 on their own and `waiting`, and becomes a member the moment the pass is paid or a seat
  opens. Off unless `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` and `GROUP_PASS_ENABLED=1` are
  all set; while it is off groups have no limit. Groups made while it was off never need one.
  A refund never removes people from a running group. Never sold inside the iPhone app.
  The 100-person cap holds even while the pass is off: the 101st waits. `pass.needed` means
  "this group must pay to go past five", not "someone is waiting". Waiting people get their group
  in a separate `waiting` list of `GET /v1/groups`, so an older app never lists a group it cannot
  open. If the organizer leaves, the longest-standing member takes over. The webhook works
  whenever its secret is set, so payments under way still count. Payment rows (Stripe ids, group
  id, amount; no account) outlive a deleted group. Money that bought nothing (a second payment,
  or one for a group deleted meanwhile) is logged as `REFUND NEEDED`, and `drome-server stats`
  shows how many are left to refund. Refunding is done by hand in Stripe.
- **`can_wait: true`** says the app can show someone waiting. The iPhone and Android apps don't
  send it: they take any success for "you're in". So they are told a full group is full, and
  groups they make never need a pass.
- **What an account may hold:** a guest 8,000 events, 2 MB of event payloads and 20 challenges;
  any other account 20,000 events, 8 MB and 50. A full 75 days is about 3,000 events. A push that
  doesn't fit is refused whole: nothing is stored or acked. The client then sends `events: []`,
  which always works and still pulls. `config: {}` does the same for `too_many_challenges`.
  Export never involves the server.
- **Sessions:** an account keeps its newest 20; expired ones are deleted.
- **If both accounts are in a group** when a guest is absorbed, the account that stays keeps its
  own name and member handle there, and takes the better place: a seat over a place in line, the
  earlier of two, and the organizer role.
- **Rolling back** to a server from before the browser app and forward again is safe with people
  waiting. Whoever the older one let in, or deleted, is taken off the line.
- **Season groups** always start on the season's date.
- **Codes to branch on, not the status alone:** 401 `bad_code` and `recent_auth_required` do not
  mean the session has ended.
- **New guests per address:** 100 at once, then one every 30 seconds; known keys are free.
- **A new challenge** made on purpose (`replace_challenge_id`), or any running one when the
  account's has finished, becomes the active one, and the other devices follow. What a second
  device logs under the old challenge before it hears stays with that challenge.
- **Counts** live in `daily_count(day, event, n)`: `link_open`, `join`, `start`, `first_log`,
  `day7`, `day30`, `day75`, and seconds-to-Day-1 in buckets. `drome-server stats` prints them.
  No person, device or address is attached. The privacy page says so.

## Links

`https://drome.day/j/#ABCD2345`. The code sits after `#`, so it needs no web-server change and
never reaches an access log. `/j/` is the app itself; it asks the server for the group's name,
shows who invited you, and one tap starts Day 1.

## Seasons

A season is a start date, a length and one short text per day, shown as a card on the day
board. It changes no rules. `lent-2027` starts Ash Wednesday, February 10, 2027. Its text has
`"status": "draft"` until a reader the owner trusts approves it; drafts are never offered on
drome.day.

## Rules that bind the interface

- Match the iPhone screen for screen: same words, order, tokens and flows
  (`ios/Drome/Views/*`). Where a browser cannot do something, say so plainly.
- Everything in ARCHITECTURE.md "Binding guardrails" holds: no calorie tracking, no partial
  credit, honest labels, the anti-chug guard always on, photos never leave the browser.
- Never "75 Hard" anywhere. Missing a day is never shamed. The app for one person stays free.
- 44 px tap targets, visible focus, works with a keyboard and a screen reader, respects
  reduced motion, light and dark.
- No third-party requests of any kind.
- `window.__dromeClock`, when a test defines it, replaces the clock. Nothing else is
  test-only in the shipped build.

## Budgets

First screen usable in under 3 s on a mid-range phone over slow 4G (1.6 Mbps, 150 ms):
HTML + JS + CSS for the first screen under 90 KB compressed; the core under 650 KB compressed
and loaded in the background while the first screen is already usable.

## Working on the interface

- Views read signals from `src/model.ts` and call its intents. A view that reads more than the
  board (a past day, the pour list) reads `model.revision.value` first, so it redraws on change.
- One file and one `.css` per screen. Class names start with the screen's name. Colours, sizes
  and shared parts come from `src/ui/`; colour literals live only in `tokens.css`.
- Text is in the interface as the iPhone has it, with "phone" changed to "browser" or "device"
  where it would be untrue. Curly quotes and apostrophes.
- `node build.mjs --single --out DIR` makes a preview build; `#demo` opens it on a half-done
  Day 14 and `#demo=N` on Day N. `node test/browser/shot.mjs DIR OUT.png '#demo'` takes a
  picture of it.
- Tests: `npm run typecheck`, `npm test`, `npm run test:browser` (Playwright from the machine).
