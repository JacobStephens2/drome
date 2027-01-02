# Drome in the browser

The whole iPhone app as a web page: `drome.day/app/`, and `drome.day/j/#CODE` for invites.
The rules engine is the phones' own (`../core`), compiled to WebAssembly. How it fits together
and what it promises is in [docs/WEB.md](../docs/WEB.md); that document is binding.

## Work on it

Needs Node 22. No Rust, unless you change the core or run the tests that talk to a server.

```
cd web
npm ci
node build.mjs --serve          # builds, then http://localhost:8000/app/
```

`/v1` is passed to a `drome-server` on port 8080 (`cargo run -p drome-server`), or to
`DROME_API`. Without one everything works except accounts and groups.

| Command | Does |
|---|---|
| `npm run typecheck` | TypeScript, no output |
| `npm test` | logic, in Node |
| `npm run test:browser` | the app in a real browser. Add names to run some: `npm run test:browser join offline` |
| `BROWSER=firefox npm run test:browser offline` | offline and updates in Firefox (or `webkit`) |
| `node test/browser/speed.test.mjs 5` | how long a new visitor waits on slow 4G, file by file |
| `node test/core/replay.mjs` | 2,600 calls to the browser's core and the phones' core, compared (first `cd bridge && cargo build --example replay`) |

The browser tests need [Playwright](https://playwright.dev), which is not a dependency:
`npm install --no-save playwright@1.63.0 && npx playwright install`.

## Ship it

The host serves `deploy/web` exactly as committed, so the built files are committed too.

1. If `core/` or `web/bridge/` changed: `./build-core.sh`. It needs Rust 1.100.1 with the
   `wasm32-unknown-unknown` target, clang, and `cargo install wasm-bindgen-cli --version 0.2.132
   --locked`. With `zopfli` installed the download is 4% smaller.
2. `node build.mjs`. Commit `deploy/web` and, after step 1, `src/core/generated`.
3. `web-ci` checks both. If you cannot build the core, take it from the failed run's
   `drome-web-core` artifact.

`static/public` holds the icons, the manifest and `share.png`, the picture under a shared link.
`node static/pictures.mjs` draws them again.

## How updates reach people

- Files in `app/a/` have a hash in their name and never change. `app/index.html` names the ones
  it needs, and `app/sw.js` lists every file with its SHA-256.
- After the first visit the service worker saves the whole app on the device. From then on Drome
  opens from there, with or without a connection. `/v1` is never saved.
- A new version is downloaded beside the old one and used only when every file has arrived and
  matches its SHA-256. It takes over at the next opening. A tab that is open stays on its version
  and can still get that version's files; the last two are kept.
- A page left open for half an hour or more moves to the new version when it comes back, unless a
  sheet is open or something is half typed.

## What the web server should send

Apache with Debian's defaults is enough; nothing here is required. These lines, in the site's
configuration (or in a `.htaccess`, if `AllowOverride` permits it), make repeat visits to an
invite faster and updates prompter:

```apache
# Needs: a2enmod headers
<LocationMatch "^/app/a/">
    Header set Cache-Control "public, max-age=31536000, immutable"
</LocationMatch>
<LocationMatch "^/(app/|j/|lent/|privacy/)?(index\.html|sw\.js|manifest\.webmanifest)?$">
    Header set Cache-Control "no-cache"
</LocationMatch>
```

Do not add compression for `.bin`: the core is stored compressed.

## Launch checklist

- [ ] The season text for Lent 2027 is a **draft** until a reader the owner trusts has approved
      it (`src/seasons/README.md`). Until then nothing links to `/lent/` and that page carries
      `noindex`; `tests/deploy/site.test.js` holds both.
- [ ] When it is approved: set `"status": "approved"` in `src/seasons/lent-2027.json`, set
      `DROME_SEASONS=lent-2027` on the server, take the `robots` line out of
      `deploy/web/lent/index.html`, rebuild, and link to `/lent/` from the front page.
      Ash Wednesday is February 10, 2027.
- [ ] The privacy page (`deploy/web/privacy/`) says what the server really keeps. Read it again
      before turning on the group pass.
- [ ] TestFlight testers have been told to back up, and save their photos, before deleting an
      older Drome.
