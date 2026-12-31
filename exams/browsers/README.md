# Three real engines, one API

    node selftest.cjs [chromium] [firefox] [webkit]   # ~17 s for all three; exit code 0 = all required checks pass
    ./setup.sh                                        # rebuild in a fresh container (root, Ubuntu 24.04)

```js
const { launch } = require('/abs/path/browsers/drive.cjs');
const b = await launch('webkit', { profileDir: '/tmp/p1', headless: true, width: 390, height: 844, initScript: 'window.__test = 1' });
await b.goto('http://localhost:3000/');
await b.eval((a, c) => a + c, 1, 2);     // or an expression string; promises awaited; args and result go through JSON
await b.waitFor(() => window.ready);     // polls eval until truthy ({ timeout, args })
await b.click('#save'); await b.type('#name', 'text');  // trusted events; both wait for the element; type appends
await b.screenshot('/tmp/x.png');
await b.offline(true);                   // see below
b.logs;                                  // [{ type, text }] console output and uncaught errors ("pageerror")
await b.kill();                          // SIGKILL of every process of this launch; b.close() is the clean way
```

Also `b.pid`, `b.pids()`, `b.version`, `b.raw` (Playwright page/context/CDP, or WebDriver `call` + `session`, and `bidi` in Firefox).
Without `profileDir` a throwaway profile is used. Several launches can run in parallel. One profileDir = one engine, one browser at a time.

| | Chromium | Firefox | WebKit |
|---|---|---|---|
| Browser | preinstalled Playwright headless shell | conda-forge build in `ff/` | Ubuntu's WebKitGTK, launcher in `webkit-src/` |
| Driven by | Playwright | geckodriver + WebDriver BiDi | WebKitWebDriver, on its own Xvfb |
| initScript | addInitScript | BiDi preload script | WebKitUserScript at document start |
| offline | context.setOffline + CDP | `Services.io.offline` | built-in forward proxy + a GNetworkMonitor module |

initScript is native in all three (iframes included, workers not), so no script-injecting proxy is needed.

`offline(true)` cuts localhost too, for the page and its service worker, sets `navigator.onLine` and fires the events.
Firefox: it also empties the HTTP cache (not CacheStorage), because an offline Firefox serves stale HTTP-cache entries.

Limits
- WebKitGTK is not Safari: same WebCore/JavaScriptCore, but other networking, media, fonts, and no iOS behaviour
  (storage eviction, home-screen apps, touch, keyboard). It still says "Safari" in its user agent.
- `navigator.storage` and OPFS are off in stock WebKitGTK but on in Safari, so the launcher turns them on.
  `launch('webkit', { webkitFeatures: [] })` gives stock WebKitGTK.
- `kill()` is a process crash, not a power cut: it cannot show that `durability: 'strict'` reached the disk.
- Firefox: `navigator.storage.persist()` stays pending on a permission prompt. Traffic is direct (no agent proxy), as in WebKit.
- All WebKit HTTP goes through the module's proxy, so server logs show the proxy's connections.
- `headless: false` needs a DISPLAY of your own. It is not covered by the self-test.
- One page per launch. In Chromium, `offline()` on extra pages opened through `raw` can leave `navigator.onLine` true after a navigation.
