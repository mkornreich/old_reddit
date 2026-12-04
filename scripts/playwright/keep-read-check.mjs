// "Keep read thread data while logged out" and "Clear read thread data" (Options → Read threads,
// PR #37). Logged out, which threads and posts you've read live in the browser session's memory
// (storage.session); opted in, they're kept on disk too, under their own names
// (keptThreadVisits, keptVisitedPosts) — apart from the ones written while logged in
// (threadVisits, visitedPosts in storage.local), so switching the option off moves just them.
// Drives the real Options page (Firefox: over the debugging protocol, since Playwright can't open
// moz-extension:// pages; Chromium: as a page) and reads the add-on's own storage. CHROMIUM=1: Chromium.
//  1. logged out, option off: a thread you open goes to the session's memory; older logged-in
//     history (seeded) stays where it is;
//  2. switching it on moves the session's read records onto the disk (the kept names); the
//     setting itself is kept on this device only (not in storage.sync);
//  3. with it on, the next thread you open goes to the kept names, not the session's memory;
//     the listing marks both as read; (Chromium) they survive a browser restart;
//  4. switching it off moves the kept ones back into the session's memory and leaves the
//     logged-in history on disk;
//  5. kept records left on disk with the option off (e.g. from an imported settings file) go to
//     the session's memory on the next Reddit page;
//  6. "Clear read thread data" (confirmed) deletes them from both places, logged-in history too;
//  7. logged in (a stand-in me.json) with the option on, read records go to the logged-in names,
//     and switching it off leaves them there.
//   node keep-read-check.mjs <ext-dir> <out-dir>       Exits non-zero on failure.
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
const SUB = "technology";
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
    `Object.fromEntries(Object.entries(x).filter(([k]) => !/^orrSubTheme:/.test(k)))))`;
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
const flip = (want) => `() => { const el = document.getElementById("keepReadData"); if (el.checked !== ${want}) el.click(); return String(el.checked); }`;
const clearReads = `() => { document.getElementById("clear-read-btn").click(); return "clicked"; }`;
const clearStatus = `() => document.getElementById("clear-read-status").textContent`;

const has = (o, k) => !!o && Object.prototype.hasOwnProperty.call(o, k);
const keysOf = (o) => Object.keys(o || {}).join(",") || "none";

async function waitListing(page) {
  await page.waitForSelector("html.orr-rebuilt #siteTable .thing.link", { timeout: 40000 }).catch(() => {});
  await page.waitForTimeout(2000);
}
// Open a thread on r/SUB with some comments (not one of `skip`); returns its t3.
async function openThread(page, skip = []) {
  await page.goto(R + "/r/" + SUB + "/", { waitUntil: "domcontentloaded" }).catch(() => {});
  await waitListing(page);
  const t = await page.evaluate((skip) => { const p = [...document.querySelectorAll("#siteTable .thing.link:not(.stickied)")]
    .find((x) => (parseInt(x.getAttribute("data-comments"), 10) || 0) > 5 && !skip.includes(x.getAttribute("data-fullname")));
    return p && { t3: p.getAttribute("data-fullname"), href: p.getAttribute("data-permalink") }; }, skip);
  if (!t) { // (what Reddit showed instead: its bot check, a rate limit…)
    await page.screenshot({ path: path.join(outDir, "no-thread.png") }).catch(() => {});
    console.log("no thread on", page.url(), "—", await page.title().catch(() => ""), "(screenshot: no-thread.png)");
    return null;
  }
  await page.goto(R + t.href, { waitUntil: "domcontentloaded" }).catch(() => {});
  await page.waitForSelector("html.orr-rebuilt .thing.comment", { timeout: 40000 }).catch(() => {});
  await page.waitForTimeout(3000); // (writes wait for me.json)
  return t.t3;
}
async function readMarks(page, ids) {
  await page.goto(R + "/r/" + SUB + "/", { waitUntil: "domcontentloaded" }).catch(() => {});
  await waitListing(page);
  return page.evaluate((ids) => ids.map((t3) => { const p = document.querySelector(`#siteTable .thing.link[data-fullname="${t3}"]`); return p ? p.classList.contains("orr-visited") : "not on the page"; }), ids);
}

// ---- logged out
const MINE = { threadVisits: { t3_mine: { t: 1790000000, c: 7 } }, visitedPosts: { t3_mine: 1790000000 }, orrRecordsMoved: true }; // (history from logged-in days)
let profile = fs.mkdtempSync(path.join(os.tmpdir(), "orr-keep-"));
let ctx = await launch(profile);
let page = await ctx.newPage();
if (CHROMIUM) await page.waitForTimeout(1000);
await store(ctx, "local", "set", MINE);
await page.goto(R + "/", { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {}); // (Reddit's first-visit check)
await waitListing(page);
const A = await openThread(page);
if (!A) { console.log("NOT TESTED: no thread found on r/" + SUB); await ctx.close(); process.exit(0); }
let local = await store(ctx, "local") || {}, sess = await store(ctx, "session") || {};
console.log("thread A:", A);
ok(has(sess.threadVisits, A) && has(sess.visitedPosts, A) && !has(local.threadVisits, A) && !has(local, "keptThreadVisits") && has(local.threadVisits, "t3_mine"),
  `1. logged out, option off: thread A is in the session's memory only (session ${has(sess.threadVisits, A)}, disk ${has(local.threadVisits, A)}, kept ${has(local, "keptThreadVisits")}); logged-in history stays (${has(local.threadVisits, "t3_mine")})`);

console.log("switch on:", await options(ctx, flip(true)));
local = await store(ctx, "local") || {}; sess = await store(ctx, "session") || {};
const sync = await store(ctx, "sync") || {};
ok(local.keepReadData === true && !has(sync, "keepReadData"), `2. the setting is kept on this device only (local ${local.keepReadData}, sync ${JSON.stringify(sync.keepReadData)})`);
ok(has(local.keptThreadVisits, A) && has(local.keptVisitedPosts, A) && !has(sess.threadVisits, A) && !has(local.threadVisits, A) && keysOf(local.threadVisits) === "t3_mine",
  `2. switching on moved A onto the disk under the kept names (kept ${keysOf(local.keptThreadVisits)}; session ${keysOf(sess.threadVisits)}; logged-in ${keysOf(local.threadVisits)})`);

const B = await openThread(page, [A]);
local = await store(ctx, "local") || {}; sess = await store(ctx, "session") || {};
console.log("thread B:", B);
ok(B && has(local.keptThreadVisits, B) && has(local.keptVisitedPosts, B) && !has(sess.threadVisits, B) && !has(local.threadVisits, B),
  `3. with it on, thread B goes to the kept names (kept ${keysOf(local.keptThreadVisits)}; session ${keysOf(sess.threadVisits)}; logged-in ${keysOf(local.threadVisits)})`);
let marks = await readMarks(page, [A, B]);
ok(marks[0] === true && marks[1] === true, `3. the listing marks A and B as read (${marks})`);

if (CHROMIUM) {
  optPage = null;
  await ctx.close();
  ctx = await launch(profile);
  page = await ctx.newPage();
  await page.waitForTimeout(1000);
  marks = await readMarks(page, [A, B]);
  local = await store(ctx, "local") || {};
  ok(marks[0] === true && marks[1] === true && has(local.keptThreadVisits, A) && has(local.keptThreadVisits, B),
    `3. after a browser restart they're still kept: A and B marked read (${marks}), kept ${keysOf(local.keptThreadVisits)}`);
}

console.log("switch off:", await options(ctx, flip(false)));
local = await store(ctx, "local") || {}; sess = await store(ctx, "session") || {};
ok(!has(local, "keptThreadVisits") && !has(local, "keptVisitedPosts") && has(sess.threadVisits, A) && has(sess.threadVisits, B) && has(sess.visitedPosts, B) && local.keepReadData === false,
  `4. switching off moved the kept ones into the session's memory (session ${keysOf(sess.threadVisits)}; kept on disk ${has(local, "keptThreadVisits")})`);
ok(keysOf(local.threadVisits) === "t3_mine" && keysOf(local.visitedPosts) === "t3_mine",
  `4. ...and left the logged-in history on disk (${keysOf(local.threadVisits)} / ${keysOf(local.visitedPosts)})`);
marks = await readMarks(page, [A, B]);
ok(marks[0] === true && marks[1] === true, `4. until the browser closes, A and B are still marked read (${marks})`);

await store(ctx, "local", "set", { keptThreadVisits: { t3_leftover: { t: 1790000000, c: 2 } } });
await page.reload({ waitUntil: "domcontentloaded" }).catch(() => {});
await waitListing(page);
await page.waitForTimeout(1500);
local = await store(ctx, "local") || {}; sess = await store(ctx, "session") || {};
ok(!has(local, "keptThreadVisits") && has(sess.threadVisits, "t3_leftover"),
  `5. kept records left on disk with the option off went to the session's memory on the next page (disk ${has(local, "keptThreadVisits")}, session ${has(sess.threadVisits, "t3_leftover")})`);

console.log("clear:", await options(ctx, clearReads));
const status = await options(ctx, clearStatus);
local = await store(ctx, "local") || {}; sess = await store(ctx, "session") || {};
ok(!has(local, "threadVisits") && !has(local, "visitedPosts") && !has(local, "keptThreadVisits") && !has(sess, "threadVisits") && !has(sess, "visitedPosts") && /cleared/i.test(status || ""),
  `6. "Clear read thread data" deleted them from both places (disk ${keysOf(local.threadVisits)}, session ${keysOf(sess.threadVisits)}; "${status}")`);
marks = await readMarks(page, [A, B]);
ok(marks[0] !== true && marks[1] !== true, `6. A and B aren't marked read any more (${marks})`);
optPage = null;
await ctx.close();
fs.rmSync(profile, { recursive: true, force: true });

// ---- logged in (a stand-in me.json), option on
profile = fs.mkdtempSync(path.join(os.tmpdir(), "orr-keep-"));
ctx = await launch(profile);
await ctx.route((u) => u.hostname === "www.reddit.com" && /\/api\/me\.json$/.test(u.pathname), (route) => route.fulfill({ status: 200, contentType: "application/json",
  body: JSON.stringify({ name: "orr_test_user", link_karma: 1, comment_karma: 2, modhash: "", has_mail: false, inbox_count: 0, created_utc: 1.6e9 }) }));
page = await ctx.newPage();
if (CHROMIUM) await page.waitForTimeout(1000);
await page.goto(R + "/", { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {}); // (Reddit's first-visit check)
await waitListing(page);
await options(ctx, flip(true));
const C = await openThread(page);
console.log("thread C:", C);
local = await store(ctx, "local") || {}; sess = await store(ctx, "session") || {};
ok(C && has(local.threadVisits, C) && !has(local.keptThreadVisits, C) && !has(sess.threadVisits, C),
  `7. logged in, option on: thread C goes to the logged-in names (logged-in ${has(local.threadVisits, C)}, kept ${has(local.keptThreadVisits, C)}, session ${has(sess.threadVisits, C)})`);
await options(ctx, flip(false));
local = await store(ctx, "local") || {};
ok(has(local.threadVisits, C) && has(local.visitedPosts, C), `7. switching it off leaves them on disk (${keysOf(local.threadVisits)})`);
await ctx.close();
fs.rmSync(profile, { recursive: true, force: true });
console.log(fails.length ? `\n${fails.length} FAILED` : "\nALL PASS");
process.exit(fails.length ? 1 : 0);
