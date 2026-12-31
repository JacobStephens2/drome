// What drome.day promises about its own pages, checked on the files that are
// deployed: nothing from anyone else's server, no missing files, a complete
// offline copy, and no draft shown to the public.
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const repo = path.join(__dirname, "../..");
// SITE=dir checks another copy.
const site = process.env.SITE ?? path.join(repo, "deploy/web");
const read = (file) => fs.readFileSync(path.join(site, file), "utf8");
const all = fs
  .readdirSync(site, { recursive: true })
  .filter((file) => fs.statSync(path.join(site, file)).isFile());
const pages = all.filter((file) => file.endsWith(".html"));
/** The file the server answers `address` with. */
const fileFor = (address) => {
  const [clean] = address.split(/[?#]/);
  return path.join(site, clean, clean.endsWith("/") ? "index.html" : "");
};

test("there are pages to check", () => {
  for (const page of ["index.html", "privacy/index.html", "lent/index.html", "app/index.html", "j/index.html"])
    assert.ok(pages.includes(page), page);
});

for (const page of pages) {
  const html = read(page);

  test(`${page} loads nothing from another server`, () => {
    const loads = [...html.matchAll(/<(?:script|img|link|iframe|source|video|audio|embed)\b[^>]*?\b(?:src|href)="([^"]*)"/g)].map((m) => m[1]);
    loads.push(...[...html.matchAll(/url\(["']?([^"')]+)|@import\s+["']([^"']+)/g)].map((m) => m[1] ?? m[2]));
    for (const address of loads) assert.match(address, /^(data:|\/(?!\/)|#)/, address);
    assert.doesNotMatch(html, /umami|recorder\.js|gtag|googletagmanager/i);
  });

  test(`${page} links only to files that exist`, () => {
    for (const [, address] of html.matchAll(/\b(?:src|href)="(\/[^"]*)"/g))
      assert.ok(fs.existsSync(fileFor(address)), `${address} is missing`);
    for (const [, address] of html.matchAll(/content="https:\/\/drome\.day(\/[^"]*)"/g))
      assert.ok(fs.existsSync(fileFor(address)), `${address} is missing`);
  });
}

test("the trademark appears only in the footer that disclaims it", () => {
  for (const file of all.filter((name) => /\.(html|js|css|svg|webmanifest)$/.test(name))) {
    const text = read(file).replace(/<footer>[\s\S]*<\/footer>/, "");
    assert.doesNotMatch(text, /75\s*hard/i, file);
  }
});

test("the offline copy lists the files that are deployed, byte for byte", () => {
  const worker = read("app/sw.js");
  const files = JSON.parse(worker.match(/const FILES = (\{[\s\S]*?\n\})/)[1]);
  for (const [address, sum] of Object.entries(files)) {
    const bytes = fs.readFileSync(fileFor(address));
    assert.equal(crypto.createHash("sha256").update(bytes).digest("hex"), sum, address);
  }
  const listed = Object.keys(files).filter((address) => address.startsWith("/app/a/")).map((address) => path.basename(address));
  assert.deepEqual(listed.sort(), fs.readdirSync(path.join(site, "app/a")).sort());
});

// Once a trusted reader has approved the text (web/README.md, "Launch
// checklist"), take the robots line out of the page and link to it freely.
test("a season whose text is a draft is kept out of sight", (t) => {
  const season = JSON.parse(fs.readFileSync(path.join(repo, "web/src/seasons/lent-2027.json"), "utf8"));
  if (season.status !== "draft") return t.skip("approved");
  assert.match(read("lent/index.html"), /<meta name="robots" content="noindex">/);
  for (const page of pages.filter((name) => name !== path.join("lent", "index.html")))
    assert.doesNotMatch(read(page), /href="[^"]*\/lent\/?["#?]/, `${page} links to /lent/`);
});
