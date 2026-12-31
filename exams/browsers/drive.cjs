'use strict';
// One small API over real Chromium (Playwright), Firefox (geckodriver + WebDriver BiDi) and
// WebKit (WebKitGTK + WebKitWebDriver). See README.md.
const fs = require('fs'), os = require('os'), path = require('path'), net = require('net'), http = require('http');
const { spawn, execFileSync } = require('child_process');
const { randomUUID } = require('crypto');

const FF = process.env.DRIVE_FIREFOX_DIR || path.join(__dirname, 'ff', 'bin');
const WK = process.env.DRIVE_WEBKIT_DIR || path.join(__dirname, 'webkit');
const EVAL_TIMEOUT = 120000, NAV_TIMEOUT = 30000;
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------------------------------------------------------------- processes
// A launch's processes = everything descended from its roots, plus everything that inherited its
// DRIVE_ID (catches processes reparented to init).
function procTree(id, roots) {
  const kids = new Map(), hit = new Set();
  for (const d of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(d)) continue;
    const pid = +d;
    try {
      const stat = fs.readFileSync(`/proc/${d}/stat`, 'latin1');
      const [state, ppid] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      if (state === 'Z') continue;
      if (!kids.has(+ppid)) kids.set(+ppid, []);
      kids.get(+ppid).push(pid);
      if (pid !== process.pid && fs.readFileSync(`/proc/${d}/environ`, 'latin1').includes(`DRIVE_ID=${id}`)) hit.add(pid);
    } catch {}
  }
  const walk = p => { for (const k of kids.get(p) || []) if (!hit.has(k) || !walk.seen.has(k)) { hit.add(k); walk.seen.add(k); walk(k); } };
  walk.seen = new Set();
  for (const r of roots) if (r && alive(r)) hit.add(r);
  for (const p of [...hit]) walk(p);
  return [...hit].sort((a, b) => a - b);
}
function alive(pid) {
  try { return !/^\d+ \(.*\) Z/s.test(fs.readFileSync(`/proc/${pid}/stat`, 'latin1')); } catch { return false; }
}
function cmdline(pid) { try { return fs.readFileSync(`/proc/${pid}/cmdline`, 'latin1').split('\0'); } catch { return []; } }
function killAll(id, roots) {
  for (let i = 0; i < 50; i++) {
    const pids = procTree(id, roots);
    if (!pids.length) return;
    for (const p of pids) try { process.kill(p, 'SIGKILL'); } catch {}
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
  throw new Error(`processes survived SIGKILL: ${procTree(id, roots)}`);
}
const live = new Set();
process.on('exit', () => { for (const s of live) try { killAll(s.id, s.roots); for (const f of s.cleanup) f(); } catch {} });
for (const [sig, code] of [['SIGINT', 130], ['SIGTERM', 143]])
  process.on(sig, () => { if (process.listenerCount(sig) === 1) process.exit(code); });

const freePort = () => new Promise((res, rej) => {
  const s = net.createServer().on('error', rej).listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)); });
});

// ---------------------------------------------------------------- shared page-side helpers
// Source of an async function body that runs `src` and yields a JSON envelope.
function envelope(fn, args) {
  const src = typeof fn === 'function' ? fn.toString() : String(fn).trim().replace(/;+$/, '');
  const list = args.map(a => a === undefined ? 'undefined' : JSON.stringify(a)).join(',');
  return `try { let v = (${src}\n); if (typeof v === 'function') v = v(${list}); v = await v;
    return JSON.stringify({ v }); } catch (e) { return JSON.stringify({ e: String(e && e.name ? e.name + ': ' + e.message : e), s: String(e && e.stack || '') }); }`;
}
function unwrap(json) {
  if (typeof json !== 'string') throw new Error(`eval returned no result: ${JSON.stringify(json)}`);
  const r = JSON.parse(json);
  if ('e' in r) throw Object.assign(new Error(r.e), { pageStack: r.s });
  return r.v;
}
async function until(what, ms, f) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timeout after ${ms} ms: ${what}`);
    await sleep(50);
  }
}

// ---------------------------------------------------------------- minimal WebDriver client
function wd(port) {
  return (method, p, body) => new Promise((res, rej) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const r = http.request({ host: '127.0.0.1', port, method, path: p, agent: false,
      headers: data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {} }, m => {
      const c = []; m.on('data', x => c.push(x)); m.on('error', rej); m.on('end', () => {
        let j; try { j = JSON.parse(Buffer.concat(c)); } catch { return rej(new Error(`bad WebDriver reply to ${method} ${p}`)); }
        if (m.statusCode >= 400) rej(Object.assign(new Error(`${j.value.error}: ${j.value.message}`), { code: j.value.error }));
        else res(j.value);
      });
    });
    r.on('error', rej); r.end(data);
  });
}
const ELEMENT = 'element-6066-11e4-a52e-4f735466cecf';
// click/type/screenshot over classic WebDriver: trusted input events in Firefox and WebKit.
function classic(call, sid) {
  const s = `/session/${sid}`;
  const find = sel => until(`selector ${sel}`, NAV_TIMEOUT, async () => {
    try { return (await call('POST', `${s}/element`, { using: 'css selector', value: sel }))[ELEMENT]; }
    catch (e) { if (e.code !== 'no such element') throw e; }
  });
  const retry = async (what, sel, f) => { // not yet visible / covered / re-rendered: try again, like Playwright
    let last;
    try { return await until(what, 10000, async () => {
      try { await f(await find(sel)); return true; } catch (e) {
        if (!/not interactable|click intercepted|stale element/.test(e.code)) throw e; last = e;
      }
    }); } catch (e) { throw last || e; }
  };
  return {
    click: sel => retry(`click ${sel}`, sel, id => call('POST', `${s}/element/${id}/click`, {})),
    type: (sel, text) => retry(`type ${sel}`, sel, id => call('POST', `${s}/element/${id}/value`, { text: String(text) })),
    shot: async file => fs.writeFileSync(file, Buffer.from(await call('GET', `${s}/screenshot`), 'base64')),
  };
}
function startDriver(state, bin, args, env, onLine) {
  const p = spawn(bin, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
  state.roots.push(p.pid);
  state.tail = '';
  p.on('error', e => { state.tail += e; });
  for (const st of [p.stdout, p.stderr]) {
    let buf = '';
    st.on('data', d => {
      state.tail = (state.tail + d).slice(-4000); buf += d;
      for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) onLine && onLine(buf.slice(0, i));
    });
  }
  return p;
}
async function newSession(state, call, caps) {
  await until('driver start', 15000, () => call('GET', '/status').then(() => true, () => false));
  try { return await call('POST', '/session', { capabilities: { alwaysMatch: caps } }); }
  catch (e) { e.message += `\n--- driver output ---\n${state.tail}`; throw e; }
}

// ---------------------------------------------------------------- Chromium
async function chromium(o, state) {
  const pw = require('playwright');
  const ctx = await pw.chromium.launchPersistentContext(o.profileDir, {
    headless: o.headless, viewport: { width: o.width, height: o.height }, env: state.env,
  });
  const main = () => procTree(state.id, []).find(p => { const c = cmdline(p); return c.some(a => a === `--user-data-dir=${o.profileDir}`) && !c.some(a => a.startsWith('--type=')) && /chrom|headless/i.test(path.basename(c[0])); });
  state.pid = main(); state.roots.push(state.pid);
  if (o.initScript) await ctx.addInitScript({ content: o.initScript });
  const page = ctx.pages()[0] || await ctx.newPage();
  page.on('console', m => o.logs.push({ type: m.type(), text: m.text() }));
  page.on('pageerror', e => o.logs.push({ type: 'pageerror', text: String(e) }));
  const cdp = await ctx.newCDPSession(page);
  const version = (await cdp.send('Browser.getVersion')).product.replace(/^.*\//, 'Chromium ');
  return {
    version, raw: { context: ctx, page, cdp },
    goto: url => page.goto(url, { timeout: NAV_TIMEOUT }).then(() => {}),
    evalJson: body => page.evaluate(`(async () => { ${body} })()`),
    click: sel => page.click(sel),
    type: async (sel, text) => {
      const l = page.locator(sel);
      await l.evaluate(e => { e.focus(); try { e.setSelectionRange(e.value.length, e.value.length); } catch {} });
      await l.pressSequentially(String(text));
    },
    screenshot: file => page.screenshot({ path: file }).then(() => {}),
    offline: async v => { // the second call keeps navigator.onLine right in documents loaded while offline
      await ctx.setOffline(v);
      await cdp.send('Network.enable');
      await cdp.send('Network.overrideNetworkState', { offline: v, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    },
    close: () => ctx.close(),
  };
}

// ---------------------------------------------------------------- Firefox
async function firefox(o, state) {
  const port = await freePort(), wsPort = await freePort();
  startDriver(state, path.join(FF, 'geckodriver'),
    ['--port', port, '--websocket-port', wsPort, '--allow-system-access', '--binary', path.join(FF, 'firefox')].map(String), state.env);
  const call = wd(port);
  const ses = await newSession(state, call, {
    webSocketUrl: true, timeouts: { script: EVAL_TIMEOUT, pageLoad: NAV_TIMEOUT },
    'moz:firefoxOptions': {
      args: ['-profile', o.profileDir, ...(o.headless ? ['-headless'] : [])],
      prefs: {
        'network.proxy.type': 0,                            // direct; the pages under test are local
        'network.disable-localhost-when-offline': true,     // offline(true) must cut localhost too
        'browser.sessionstore.resume_from_crash': false, 'toolkit.startup.max_resumed_crashes': -1,
        'app.update.auto': false, 'app.normandy.enabled': false, 'extensions.update.enabled': false,
        'datareporting.policy.dataSubmissionEnabled': false, 'toolkit.telemetry.enabled': false,
      },
    },
  });
  state.pid = ses.capabilities['moz:processID'];
  state.roots.push(state.pid);
  const s = `/session/${ses.sessionId}`, ui = classic(call, ses.sessionId);

  const ws = new WebSocket(ses.capabilities.webSocketUrl), pending = new Map();
  let n = 0;
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('BiDi socket failed')); });
  ws.onclose = ws.onerror = () => { for (const p of pending.values()) p.rej(new Error('browser connection closed')); pending.clear(); };
  ws.onmessage = m => {
    const d = JSON.parse(m.data);
    if (d.type === 'event') {
      if (d.method === 'log.entryAdded') o.logs.push({ type: d.params.type === 'javascript' ? 'pageerror' : d.params.level, text: d.params.text });
      return;
    }
    const p = pending.get(d.id); if (!p) return; pending.delete(d.id);
    d.type === 'success' ? p.res(d.result) : p.rej(new Error(`${d.error}: ${d.message}`));
  };
  const bidi = (method, params) => new Promise((res, rej) => {
    if (ws.readyState !== 1) return rej(new Error('browser connection closed'));
    pending.set(++n, { res, rej }); ws.send(JSON.stringify({ id: n, method, params }));
  });
  const context = (await bidi('browsingContext.getTree', {})).contexts[0].context;
  await bidi('session.subscribe', { events: ['log.entryAdded'] });
  await bidi('browsingContext.setViewport', { context, viewport: { width: o.width, height: o.height } });
  if (o.initScript) await bidi('script.addPreloadScript', { functionDeclaration: `() => {\n${o.initScript}\n}` });
  return {
    version: `Firefox ${ses.capabilities.browserVersion}`, raw: { call, session: s, bidi, context },
    goto: url => call('POST', `${s}/url`, { url }).then(() => {}),
    evalJson: async body => {
      const r = await bidi('script.callFunction', { functionDeclaration: `async () => { ${body} }`, awaitPromise: true, target: { context } });
      if (r.type === 'exception') throw new Error(r.exceptionDetails.text);
      return r.result.value;
    },
    click: ui.click, type: ui.type, screenshot: ui.shot,
    offline: async v => {
      await call('POST', `${s}/moz/context`, { context: 'chrome' });
      // An offline Firefox serves even stale HTTP-cache entries, which would hide a missing service
      // worker cache; so the HTTP cache (not CacheStorage) is emptied on the way offline.
      try { await call('POST', `${s}/execute/sync`, { args: [v], script: `Services.io.manageOfflineStatus = false;
        Services.io.offline = arguments[0];
        if (arguments[0]) { Services.obs.notifyObservers(null, "net:cancel-all-connections"); Services.cache2.clear(); }` }); }
      finally { await call('POST', `${s}/moz/context`, { context: 'content' }); }
    },
    close: async () => { await call('DELETE', s); ws.close(); },
  };
}

// ---------------------------------------------------------------- WebKit
// WebKitGTK has no offline switch, so all its traffic goes through this forward proxy, which
// refuses while offline. netmon.c drives navigator.onLine and the online/offline events.
function switchProxy() {
  const socks = new Set(); let off = false;
  const srv = http.createServer((q, r) => {
    let u; try { u = new URL(q.url); } catch { r.writeHead(400).end(); return; }
    const headers = [];
    for (let i = 0; i < q.rawHeaders.length; i += 2) if (!/^proxy-/i.test(q.rawHeaders[i])) headers.push(q.rawHeaders[i], q.rawHeaders[i + 1]);
    const up = http.request({ host: u.hostname.replace(/^\[|\]$/g, ''), port: u.port || 80, method: q.method, path: u.pathname + u.search, headers, setHost: false }, m => {
      r.writeHead(m.statusCode, m.statusMessage, m.rawHeaders); m.pipe(r); m.on('error', () => r.destroy());
    });
    up.on('error', () => q.socket.destroy()); r.on('close', () => up.destroy()); q.pipe(up);
  });
  srv.on('connect', (q, c, head) => { // https and WebSocket
    const i = q.url.lastIndexOf(':');
    const up = net.connect(+q.url.slice(i + 1), q.url.slice(0, i).replace(/^\[|\]$/g, ''), () => { c.write('HTTP/1.1 200 OK\r\n\r\n'); up.write(head); up.pipe(c); c.pipe(up); });
    up.on('error', () => c.destroy()); c.on('error', () => up.destroy()); c.on('close', () => up.destroy());
  });
  srv.on('connection', c => { if (off) return c.destroy(); socks.add(c); c.on('close', () => socks.delete(c)); });
  return new Promise(res => srv.listen(0, '127.0.0.1', () => { srv.unref(); res({
    port: srv.address().port, set: v => { off = v; if (v) for (const c of socks) c.destroy(); },
    stop: () => { srv.close(); for (const c of socks) c.destroy(); } }); }));
}
// Stable WebKit features that Safari ships but WebKitGTK leaves off: navigator.storage and OPFS.
const WK_FEATURES = ['StorageAPI', 'StorageAPIEstimate', 'FileSystem', 'FileSystemWritableStream', 'AccessHandle'];
async function webkit(o, state) {
  const proxy = await switchProxy();
  state.cleanup.push(proxy.stop);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'drive-wk-'));
  state.cleanup.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const netFile = path.join(tmp, 'net'); fs.writeFileSync(netFile, '1');
  const env = { ...state.env, GDK_BACKEND: 'x11', NO_AT_BRIDGE: '1', LIBGL_ALWAYS_SOFTWARE: '1',
    GSETTINGS_BACKEND: 'memory', GIO_EXTRA_MODULES: path.join(WK, 'gio'), GIO_USE_NETWORK_MONITOR: 'drivefile', DRIVE_NET_FILE: netFile };
  if (o.headless) {
    const x = spawn('Xvfb', ['-displayfd', '3', '-screen', '0', `${Math.max(o.width, 1280)}x${Math.max(o.height, 1024)}x24`, '-nolisten', 'tcp'],
      { env: state.env, stdio: ['ignore', 'ignore', 'ignore', 'pipe'] });
    state.roots.push(x.pid);
    env.DISPLAY = ':' + await new Promise((res, rej) => {
      let b = ''; x.stdio[3].on('data', d => { b += d; if (b.includes('\n')) res(b.trim()); });
      x.on('error', rej); x.on('exit', c => rej(new Error(`Xvfb exited with ${c}`)));
    });
  }
  const args = [`--profile=${o.profileDir}`, `--width=${o.width}`, `--height=${o.height}`, `--proxy=http://127.0.0.1:${proxy.port}`];
  const features = o.webkitFeatures || WK_FEATURES;
  if (features.length) args.push(`--features=${features.join(',')}`);
  if (o.initScript) { const f = path.join(tmp, 'init.js'); fs.writeFileSync(f, `(() => {\n${o.initScript}\n})();`); args.push(`--init-script=${f}`); }
  const port = await freePort();
  startDriver(state, 'WebKitWebDriver', [`--port=${port}`], env, line => {
    const m = /\bCONSOLE (?:([A-Z]+) )?(LOG|WARN|ERROR|INFO|DEBUG) (.*)$/.exec(line);
    if (m) o.logs.push({ type: m[1] === 'JS' && m[2] === 'ERROR' ? 'pageerror' : m[2].toLowerCase(), text: m[3] });
  });
  const call = wd(port);
  const ses = await newSession(state, call, {
    timeouts: { script: EVAL_TIMEOUT, pageLoad: NAV_TIMEOUT },
    'webkitgtk:browserOptions': { binary: path.join(WK, 'wk-launcher'), args },
  });
  state.pid = procTree(state.id, []).find(p => path.basename(cmdline(p)[0] || '') === 'wk-launcher');
  const s = `/session/${ses.sessionId}`, ui = classic(call, ses.sessionId);
  return {
    version: `WebKitGTK ${ses.capabilities.browserVersion}`, raw: { call, session: s },
    goto: async url => {
      await call('POST', `${s}/url`, { url });
      const at = await call('GET', `${s}/url`); // the driver reports success for failed loads, leaving about:blank
      if (at === 'about:blank' && url !== at) throw new Error(`navigation to ${url} failed`);
    },
    evalJson: body => call('POST', `${s}/execute/async`, { script: `const done = arguments[arguments.length - 1]; (async () => { ${body} })().then(done);`, args: [] }),
    click: ui.click, type: ui.type, screenshot: ui.shot,
    offline: async v => { proxy.set(v); fs.writeFileSync(netFile, v ? '0' : '1'); },
    close: () => call('DELETE', s),
  };
}

// ---------------------------------------------------------------- public API
async function launch(engine, opts = {}) {
  const start = { chromium, firefox, webkit }[engine];
  if (!start) throw new Error(`unknown engine ${engine}`);
  const o = { headless: true, width: 390, height: 844, ...opts, logs: [] };
  const state = { id: randomUUID(), roots: [], cleanup: [], pid: 0 };
  if (!o.profileDir) { // throwaway profile
    o.profileDir = fs.mkdtempSync(path.join(os.tmpdir(), `drive-${engine}-`));
    state.cleanup.push(() => fs.rmSync(o.profileDir, { recursive: true, force: true }));
  }
  o.profileDir = path.resolve(o.profileDir); fs.mkdirSync(o.profileDir, { recursive: true });
  state.env = { ...process.env, DRIVE_ID: state.id };
  live.add(state);
  const finish = () => { killAll(state.id, state.roots); live.delete(state); for (const f of state.cleanup.splice(0)) f(); };
  let e;
  try { e = await start(o, state); } catch (err) { finish(); throw err; }
  const b = {
    engine, version: e.version, pid: state.pid, profileDir: o.profileDir, logs: o.logs, raw: e.raw,
    goto: e.goto,
    eval: async (fn, ...args) => unwrap(await e.evalJson(envelope(fn, args))),
    waitFor: (fn, { timeout = 10000, args = [] } = {}) => until(`waitFor ${fn}`, timeout, () => b.eval(fn, ...args)),
    click: e.click, type: e.type, screenshot: e.screenshot,
    offline: async v => { await e.offline(!!v); await until('navigator.onLine to change', 5000, () => b.eval('navigator.onLine').then(x => x === !v)); },
    pids: () => procTree(state.id, state.roots),
    close: async () => { if (live.has(state)) try { await e.close(); } finally { finish(); } },
    kill: async () => { if (live.has(state)) finish(); },
  };
  return b;
}
module.exports = { launch };
