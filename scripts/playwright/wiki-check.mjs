// Wiki pages (v3.17.54), on r/zlibrary/wiki/index/access. Real Reddit. Firefox (CHROMIUM=1: Chromium).
// A. Logged out (Reddit refuses the wiki's .json; its own page has the wiki):
//  1. Opened afresh: rebuilt, with the wiki's text and headings (their wiki_ ids kept), "revision
//     by <user> … ago" under it, and the subreddit's sidebar; not Reddit's own page.
//  2. A link to a heading on the same page (written as the page's full address, as wikis do):
//     the address gets the #…, the heading comes to the top, and the page isn't loaded again.
//  3. Back: the #… goes, back where you were, still not loaded again.
//  4. The wiki's "Go back to the Index" link: the index opens in-page, rebuilt.
//  5. Back: the access page again, in-page.
//  6. An address with a heading in it, opened afresh: that heading at the top once it's built.
//  7. A wiki page that doesn't exist: Reddit's own page (it says so), nothing rebuilt.
// B. A stand-in login (me.json answered here):
//  8. The wiki's .json (answered here) is what shows, with its "revision by".
//  9. The .json refused for now (429): Reddit's own page for the wiki is read instead.
//   node wiki-check.mjs <ext-dir> <out-dir>     Exits non-zero on failure.
import "./hidden-display.mjs"; // keep browser windows off the desktop (Wayland)
import { firefox, chromium } from "playwright";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const [extDir, outDir] = process.argv.slice(2);
fs.mkdirSync(outDir, { recursive: true });
const CHROMIUM = process.env.CHROMIUM === "1";
const ADDON_ID = "old-reddit-redirect@extension.local";
const R = "https://www.reddit.com";
let PORT = 0;
const fails = [];
const ok = (cond, msg) => { if (!cond) fails.push(msg); console.log((cond ? "PASS " : "FAIL ") + msg); };
async function launch(profile) {
  PORT = 6000 + Math.floor(Math.random() * 1000);
  const ctx = CHROMIUM ? await chromium.launchPersistentContext(profile, { channel: "chromium", headless: false, viewport: { width: 1400, height: 900 },
    args: [`--disable-extensions-except=${path.resolve(extDir)}`, `--load-extension=${path.resolve(extDir)}`, "--window-position=-3000,0"] })
    : await firefox.launchPersistentContext(profile, { headless: false, viewport: { width: 1400, height: 900 }, args: ["-start-debugger-server", String(PORT)],
      firefoxUserPrefs: { "devtools.debugger.remote-enabled": true, "devtools.debugger.prompt-connection": false, "devtools.chrome.enabled": true,
        "xpinstall.signatures.required": false, "extensions.background.idle.timeout": 3600000 } });
  if (!CHROMIUM) for (let i = 0; i < 20; i++) { try { await rdpInstall(path.resolve(extDir)); break; } catch (e) { if (i === 19) throw e; await new Promise((r) => setTimeout(r, 500)); } }
  return ctx;
}
function rdp(handler, ms = 20000) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(PORT, "127.0.0.1"); let buf = Buffer.alloc(0);
    const timer = setTimeout(() => { sock.destroy(); reject(new Error("rdp timeout")); }, ms);
    const send = (o) => { const s = JSON.stringify(o); sock.write(Buffer.byteLength(s) + ":" + s); };
    sock.on("data", (d) => { buf = Buffer.concat([buf, d]); for (;;) { const c = buf.indexOf(58); if (c < 0) return; const len = parseInt(buf.subarray(0, c).toString(), 10); if (buf.length < c + 1 + len) return;
      const msg = JSON.parse(buf.subarray(c + 1, c + 1 + len).toString("utf8")); buf = buf.subarray(c + 1 + len);
      try { const r = handler(msg, send); if (r !== undefined) { clearTimeout(timer); sock.end(); resolve(r); } } catch (e) { clearTimeout(timer); sock.end(); reject(e); } } });
    sock.on("error", (e) => { clearTimeout(timer); reject(e); });
  });
}
function rdpInstall(dir) { let step = 0; return rdp((m, send) => {
  if (step === 0) { step = 1; send({ to: "root", type: "getRoot" }); }
  else if (step === 1 && m.addonsActor) { step = 2; send({ to: m.addonsActor, type: "installTemporaryAddon", addonPath: dir }); }
  else if (step === 2 && (m.addon || m.error)) { if (m.error) throw new Error(m.error); return m.addon; } }); }
// Run JS in one of the add-on's own documents (Firefox): its background page, or the Options page.
function frameEval(urlRe, js) { let step = 0; return rdp((m, send) => {
  if (step === 0) { step = 1; send({ to: "root", type: "listAddons" }); }
  else if (step === 1 && m.addons) { step = 2; send({ to: m.addons.find((a) => a.id === ADDON_ID).actor, type: "getWatcher" }); }
  else if (step === 2 && m.actor) { step = 3; send({ to: m.actor, type: "watchTargets", targetType: "frame" }); }
  else if (step === 3 && m.type === "target-available-form" && urlRe.test(m.target.url || "")) { step = 4; send({ to: m.target.consoleActor, type: "evaluateJSAsync", text: js, mapped: { await: true } }); }
  else if (step === 4 && m.type === "evaluationResult") { if (m.hasException || m.topLevelAwaitRejected) throw new Error("frameEval: " + JSON.stringify(m.exceptionMessage || "rejected")); return m.result === undefined ? null : m.result; }
  else if (m.error) throw new Error(m.error + ": " + (m.message || "")); }); }
const BG_RE = /^moz-extension:.*_generated_background_page/;
const OPT_RE = /^moz-extension:.*\/options\.html/;

let extId = null;
async function chromeExtId(ctx) {
  if (!extId) { const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent("serviceworker", { timeout: 10000 }); extId = new URL(sw.url()).host; }
  return extId;
}
// the add-on's storage, as the add-on itself sees it
async function store(ctx, area, op = "get", arg = null) {
  const js = `${CHROMIUM ? "chrome" : "browser"}.storage.${area}.${op}(${JSON.stringify(arg)}).then((x) => JSON.stringify(x == null ? null : ` +
    `Object.fromEntries(Object.entries(x).map(([k, v]) => [k, /^orrSubTheme:/.test(k) ? true : v]))))`; // (a look sums up as true: Firefox's debugging protocol hands back a long string as a handle)
  if (!CHROMIUM) return JSON.parse(await frameEval(BG_RE, js) || "null");
  const p = await ctx.newPage();
  await p.goto(`chrome-extension://${await chromeExtId(ctx)}/options.html`).catch(() => {});
  const r = await p.evaluate(js);
  await p.close();
  return JSON.parse(r || "null");
}
// The Options page, opened the way a user would; `js` runs in it ("Clear…" is confirmed).
let optPage = null;
async function options(ctx, js) {
  if (CHROMIUM) {
    if (!optPage) {
      optPage = await ctx.newPage();
      optPage.on("dialog", (d) => d.accept());
      await optPage.goto(`chrome-extension://${await chromeExtId(ctx)}/options.html`);
      await optPage.waitForTimeout(800);
    }
    const r = await optPage.evaluate(`(${js})()`);
    await optPage.waitForTimeout(2000);
    return r;
  }
  if (!optPage) {
    await frameEval(BG_RE, `browser.tabs.create({ url: browser.runtime.getURL("options.html") }).then(() => "ok")`);
    await new Promise((r) => setTimeout(r, 1500));
    optPage = true;
  }
  const r = await frameEval(OPT_RE, `window.confirm = () => true; (${js})()`);
  await new Promise((res) => setTimeout(res, 2000));
  return r;
}
const has = (o, k) => !!o && Object.prototype.hasOwnProperty.call(o, k);

const WIKI = "/r/zlibrary/wiki/index/access/";
const state = (page) => page.evaluate(() => {
  const md = document.querySelector(".wiki-page-content .md");
  return { rebuilt: document.documentElement.classList.contains("orr-rebuilt"), path: location.pathname, hash: location.hash, y: Math.round(scrollY), mark: window.__orrMark || 0,
    text: md ? md.textContent.replace(/\s+/g, " ").trim().slice(0, 120) : "", heads: md ? Array.from(md.querySelectorAll("h1,h2,h3,h4"), (h) => h.id) : [],
    revised: ((document.querySelector(".orr-wiki-revised") || {}).textContent || "").replace(/\s+/g, " ").trim(),
    side: ((document.querySelector(".side") || {}).textContent || "").replace(/\s+/g, " ").trim().slice(0, 300) };
});
const topOf = (page, id) => page.evaluate((id) => { const el = document.getElementById(id); return el ? Math.round(el.getBoundingClientRect().top) : null; }, id);
async function session(fakeLogin, wikiJson) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "orr-wiki-"));
  const ctx = await launch(profile);
  const logs = [], asks = [];
  if (fakeLogin) await ctx.route((u) => u.hostname === "www.reddit.com" && /\/api\/me\.json$/.test(u.pathname), (route) => route.fulfill({ status: 200, contentType: "application/json",
    body: JSON.stringify({ name: "orr_test_user", link_karma: 1, comment_karma: 2, modhash: "", has_mail: false, inbox_count: 0, created_utc: 1.6e9 }) }));
  // what's asked for (heard, not intercepted); B answers the wiki's .json itself
  ctx.on("request", (req) => { const u = new URL(req.url()); if (u.hostname === "www.reddit.com" && /\/wiki\//.test(u.pathname)) asks.push(req.resourceType() + " " + u.pathname); });
  if (wikiJson) await ctx.route((u) => u.hostname === "www.reddit.com" && /\/wiki\/.*\.json$/.test(u.pathname), (route) => wikiJson(route));
  const page = await ctx.newPage();
  page.on("console", (m) => { if (/Classic Layout/.test(m.text())) logs.push(m.text()); });
  for (let i = 0; i < 2; i++) { // (Reddit's first-visit check)
    await page.goto(R + "/r/zlibrary/", { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
    if (await page.waitForSelector("html.orr-rebuilt #siteTable", { timeout: 40000 }).then(() => true).catch(() => false)) break;
  }
  if (await page.evaluate(() => /Prove your humanity/i.test(document.body.innerText)).catch(() => false)) {
    console.log("NOT TESTED: Reddit showed its CAPTCHA (never solve it)"); await ctx.close(); process.exit(1);
  }
  return { ctx, page, logs, asks, profile };
}
const openWiki = async (page, url) => {
  await page.goto(R + url, { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
  await page.waitForSelector("html.orr-rebuilt .wiki-page-content .md", { timeout: 40000 }).catch(() => {});
  await page.waitForTimeout(2500);
};

// ---------------- A. logged out
let { ctx, page, logs, asks, profile } = await session(false, null);
// 1. (what the warm-up said doesn't count: its first visit can be refused)
asks.length = 0; logs.length = 0;
await openWiki(page, WIKI);
await page.waitForFunction(() => /zlibrary/i.test((document.querySelector(".side") || {}).textContent || ""), null, { timeout: 15000 }).catch(() => {});
let s = await state(page);
console.log("  1.", JSON.stringify(Object.assign({}, s, { side: s.side.slice(0, 80) })), "| asked", JSON.stringify(asks), "| console", JSON.stringify(logs));
ok(s.rebuilt && /How to access Z-Library/i.test(s.text) && s.heads.length >= 4 && s.heads.every((id) => /^wiki_/.test(id)), `1. rebuilt, with the wiki's text and its headings' wiki_ ids (${s.heads.length}: ${s.heads.slice(0, 3).join(", ")} …)`);
ok(/^revision by [\w-]+ \d+ \w+ ago$/.test(s.revised), `1. "revision by" under it ("${s.revised}")`);
ok(/zlibrary/i.test(s.side), `1. the subreddit's sidebar ("${s.side.slice(0, 60)}…")`);
ok(!logs.some((l) => /showing Reddit's own page/.test(l)), `1. not Reddit's own page`);
await page.screenshot({ path: path.join(outDir, "wiki-access.png") }).catch(() => {});
const heads = s.heads;

// 2. a link to a heading on the same page
const target = heads[Math.min(3, heads.length - 1)];
await page.evaluate((id) => {
  window.__orrMark = 7;
  const a = document.createElement("a"); a.id = "orr-test-anchor"; a.textContent = "to a heading";
  a.href = "https://www.reddit.com/r/zlibrary/wiki/index/access/#" + id;
  document.querySelector(".wiki-page-content .md").prepend(a);
}, target);
asks.length = 0;
const y0 = (await state(page)).y;
await page.click("#orr-test-anchor").catch(() => {});
await page.waitForTimeout(1500);
s = await state(page);
let top = await topOf(page, target);
ok(s.hash === "#" + target && top != null && top >= -5 && top <= 80 && s.mark === 7 && asks.length === 0,
  `2. a link to a heading on this page: the address has it, the heading is at the top (${top}px), nothing loaded (${asks.length} asked; marker ${s.mark})`);
// 3. Back
await page.goBack().catch(() => {});
await page.waitForTimeout(1500);
s = await state(page);
ok(s.hash === "" && Math.abs(s.y - y0) <= 5 && s.mark === 7 && asks.length === 0 && s.rebuilt, `3. Back: the #… goes, back where you were (y ${s.y}, was ${y0}), nothing loaded (${asks.length} asked)`);

// 4. "Go back to the Index"
const idxHref = await page.evaluate(() => { const a = Array.from(document.querySelectorAll(".wiki-page-content .md a")).find((x) => /back to the index/i.test(x.textContent)); return a ? a.getAttribute("href") : ""; });
await page.evaluate(() => { const a = Array.from(document.querySelectorAll(".wiki-page-content .md a")).find((x) => /back to the index/i.test(x.textContent)); if (a) { a.id = "orr-test-index"; a.scrollIntoView(); } });
await page.click("#orr-test-index").catch(() => {});
await page.waitForFunction(() => /\/wiki\/index\/?$/.test(location.pathname) && document.querySelector(".wiki-page-content .md"), null, { timeout: 30000 }).catch(() => {});
await page.waitForTimeout(2000);
s = await state(page);
console.log("  4.", idxHref, JSON.stringify(Object.assign({}, s, { side: undefined })));
ok(/\/r\/zlibrary\/wiki\/index\/?$/.test(s.path) && s.rebuilt && s.mark === 7 && s.text.length > 50 && !/How to access Z-Library/i.test(s.text.slice(0, 40)),
  `4. "Go back to the Index" opens the index in-page, rebuilt ("${s.text.slice(0, 60)}…"; marker ${s.mark})`);
await page.screenshot({ path: path.join(outDir, "wiki-index.png") }).catch(() => {});
// 5. Back
await page.goBack().catch(() => {});
// (its first heading: the index mentions "How to access" too)
await page.waitForFunction(() => /\/access\/?$/.test(location.pathname) && /^\s*How to access Z-Library/i.test((document.querySelector(".wiki-page-content .md") || {}).textContent || ""), null, { timeout: 30000 }).catch(() => {});
s = await state(page);
console.log("  5.", JSON.stringify(Object.assign({}, s, { side: undefined, heads: s.heads.length })));
ok(/\/access\/?$/.test(s.path) && s.mark === 7 && /How to access Z-Library/i.test(s.text), `5. Back: the access page again, in-page (marker ${s.mark})`);

// 6. an address with a heading in it, opened afresh
const deep = heads[Math.min(4, heads.length - 1)];
await page.goto("about:blank").catch(() => {}); // (else the same page with a #… is only a jump on it)
await openWiki(page, WIKI + "#" + deep);
await page.waitForTimeout(1000);
top = await topOf(page, deep);
console.log("  6.", JSON.stringify(Object.assign({}, await state(page), { side: undefined, text: undefined })));
ok(top != null && top >= -5 && top <= 120, `6. opened at ${WIKI}#${deep}: that heading is at the top once built (${top}px)`);

// 7. a wiki page that doesn't exist
logs.length = 0;
await page.goto(R + "/r/zlibrary/wiki/orr_no_such_page_x7/", { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
await page.waitForTimeout(10000);
s = await state(page);
const said = await page.evaluate(() => document.body.innerText.replace(/\s+/g, " ").slice(0, 200));
console.log("  7.", JSON.stringify(logs), "|", said);
ok(!s.rebuilt && logs.some((l) => /couldn't load the wiki page/.test(l)), `7. a wiki page that doesn't exist: Reddit's own page ("${said.slice(0, 80)}…")`);
await page.screenshot({ path: path.join(outDir, "wiki-missing.png") }).catch(() => {});
await ctx.close();
fs.rmSync(profile, { recursive: true, force: true });

// ---------------- B. a stand-in login
const fixture = { kind: "wikipage", data: { content_md: "", may_revise: false, revision_date: Math.floor(Date.now() / 1000) - 3 * 86400,
  revision_by: { kind: "t2", data: { name: "orr_fixture_mod" } },
  content_html: '<!-- SC_OFF --><div class="md wiki"><h1 id="wiki_orr_fixture_heading">orr fixture heading</h1><p>From the JSON.</p></div><!-- SC_ON -->' } };
for (const mode of ["json", "429"]) {
  ({ ctx, page, logs, asks, profile } = await session(true, (route) => mode === "json"
    ? route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(fixture) })
    : route.fulfill({ status: 429, contentType: "application/json", body: '{"message":"Too Many Requests","error":429}', headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "60" } })));
  asks.length = 0;
  await openWiki(page, WIKI);
  s = await state(page);
  const user = await page.evaluate(() => ((document.querySelector("#header .user a") || {}).textContent || ""));
  console.log(`  B ${mode}:`, JSON.stringify(Object.assign({}, s, { side: undefined })), "| user", user, "| asked", JSON.stringify(asks));
  if (mode === "json") ok(s.rebuilt && /orr fixture heading/.test(s.text) && s.heads.join() === "wiki_orr_fixture_heading" && /^revision by orr_fixture_mod 3 days ago$/.test(s.revised) && /orr_test_user/.test(user),
    `8. logged in: the wiki's .json is what shows, with its "revision by" ("${s.text.slice(0, 40)}"; "${s.revised}")`);
  else ok(s.rebuilt && /How to access Z-Library/i.test(s.text) && asks.some((a) => /\.json$/.test(a)) && asks.some((a) => /\/access\/$/.test(a) && !/^document/.test(a)),
    `9. the .json refused for now (429): Reddit's own page for the wiki is read instead ("${s.text.slice(0, 40)}"; ${JSON.stringify(asks)})`);
  await ctx.close();
  fs.rmSync(profile, { recursive: true, force: true });
}

console.log(fails.length ? `\n${fails.length} FAILED` : "\nALL PASS");
process.exit(fails.length ? 1 : 0);
