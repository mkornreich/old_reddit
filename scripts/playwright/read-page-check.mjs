// PR #42 (dirkaw): the "read" page (/read/, the add-on's own; since the saved page, "saved" has its
// place in the top bar, so a link to /read/ is put in the page here): threads you
// read in the last 7 days that have new comments since, from every subreddit, most recently read
// first. Firefox (CHROMIUM=1: Chromium).
// A. Logged out, real Reddit. Five read records are set in the session's memory (as if read an
//    hour or less ago): three busy r/AskReddit threads with fewer comments than now, one with more
//    (no new comments), one thread that doesn't exist; plus one read 8 days ago (not counted).
//    1. /r/…'s top bar has "saved", not "read"; /read/ opened afresh (Reddit's "page not found") is rebuilt; beside "read threads" in the header, "5 threads read in this browser
//       session", its hover text explaining the session-only records; the box at the bottom says
//       how far the checks have got, then the result ("All 5 checked · 3 with new comments · …");
//    2. the three are listed, most recently read first, each with "N new" and "untrack";
//    3. "untrack" removes the row and the record, and the box and the header count one fewer;
//    4. a row's thread opened in-page, then Back: that thread is gone from the page (its record holds
//       today's count), the other row stays, and nothing is asked again (answers kept 30 minutes);
//    5. a link to /read/ in a listing opens the page in-page, from the answers it has (issue #43: a
//       return visit asks nothing by itself; "check N more" would).
// B. A stand-in login (me.json answered here) and Reddit's /api/info answered here: one request
//    checks all three records, no thread page is read; one is listed ("4 new"), one has no new
//    comments, and one missing from the answer counts as deleted. With /api/info refused (403),
//    it falls back to reading the threads' pages.
//   node read-page-check.mjs <ext-dir> <out-dir>      Exits non-zero on failure.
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



const now = () => Math.floor(Date.now() / 1000);
let page;
const waitRebuilt = async (sel = "html.orr-rebuilt") => { await page.waitForSelector(sel, { timeout: 40000 }).catch(() => {}); };
const waitDone = async (ms = 90000) => { // the box: no longer checking
  const t0 = Date.now();
  await page.waitForFunction(() => { const b = document.querySelector(".orr-read-status"); return b && b.textContent && !b.classList.contains("orr-busy"); }, null, { timeout: ms }).catch(() => {});
  return Date.now() - t0;
};
const rows = () => page.evaluate(() => Array.from(document.querySelectorAll("#siteTable > .thing.link[data-fullname]")).map((t) => ({
  id: t.getAttribute("data-fullname"), isNew: (t.querySelector(".orr-newcount") || {}).textContent || "", untrack: !!t.querySelector("a.orr-untrack") })));
const box = () => page.evaluate(() => {
  const b = document.querySelector(".orr-read-status");
  const c = document.querySelector(".orr-read-count"); // (beside "read threads" in the header)
  return b ? { text: b.textContent, busy: b.classList.contains("orr-busy"), count: c ? c.textContent : "", title: c ? c.title : "" } : null;
});
const barLink = (label) => page.evaluate((label) => { const a = Array.from(document.querySelectorAll("#sr-header-area a")).find((x) => x.textContent === label); return a ? { href: a.getAttribute("href"), selected: a.classList.contains("selected") } : null; }, label);

// ---------------- A. logged out
let profile = fs.mkdtempSync(path.join(os.tmpdir(), "orr-read-"));
let ctx = await launch(profile);
let threadAsks = 0;
await ctx.route((u) => u.hostname === "www.reddit.com" && /\/comments\//.test(u.pathname), (route) => { threadAsks++; route.continue(); });
page = await ctx.newPage();
for (let i = 0; i < 2; i++) { // (Reddit's first-visit check)
  await page.goto(R + "/r/AskReddit/", { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
  if (await page.waitForSelector("html.orr-rebuilt #siteTable .thing.link", { timeout: 40000 }).then(() => true).catch(() => false)) break;
}
if (await page.evaluate(() => /Prove your humanity/i.test(document.body.innerText)).catch(() => false)) {
  console.log("NOT TESTED: Reddit showed its CAPTCHA (never solve it)"); await ctx.close(); process.exit(1);
}
await page.waitForTimeout(1500);
const sl = await barLink("saved"), rl = await barLink("read");
ok(sl && sl.href === "/saved/" && !sl.selected && !rl, `1. a subreddit's top bar has "saved", not "read" (${JSON.stringify({ sl, rl })})`);
const busy = await page.evaluate(() => Array.from(document.querySelectorAll("#siteTable > .thing.link:not(.stickied)")).map((t) => ({ id: t.getAttribute("data-fullname"), c: +t.getAttribute("data-comments") || 0 })).filter((x) => x.c >= 20));
if (busy.length < 5) { console.log("NOT TESTED: fewer than 5 r/AskReddit threads with 20+ comments", busy.length); await ctx.close(); process.exit(1); }
const [A, B, C, D, F] = busy;
const E = { id: "t3_zzzzzzz9", c: 3 };
const T = now();
await store(ctx, "session", "set", { threadVisits: {
  [A.id]: { t: T - 600, c: A.c - 3 }, [B.id]: { t: T - 1200, c: B.c - 3 }, [C.id]: { t: T - 1800, c: C.c - 3 },
  [D.id]: { t: T - 900, c: D.c + 100000 }, [E.id]: { t: T - 1500, c: E.c }, [F.id]: { t: T - 8 * 86400, c: F.c - 3 } } });
console.log("records:", JSON.stringify({ A, B, C, D, E, F }));

threadAsks = 0;
await page.goto(R + "/read/", { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
await waitRebuilt(".orr-read-status");
await page.waitForTimeout(1500);
const early = await box();
const took = await waitDone();
const done = await box();
await page.screenshot({ path: path.join(outDir, "read-page.png") }).catch(() => {});
console.log("box while checking:", JSON.stringify(early), "| done after", took, "ms:", JSON.stringify(done), "| thread pages asked:", threadAsks);
ok(await page.evaluate(() => document.documentElement.classList.contains("orr-rebuilt") && /read threads/.test(document.title)),
  `1. /read/ opened afresh is rebuilt`);
ok(!!early && (early.busy ? /^Checking… \d of 5 checked · \d with new comments/.test(early.text) : true),
  `1. while checking, the box says how far it has got ("${early && early.text}")`);
ok(!!done && /^All 5 checked · 3 with new comments · 1 (deleted or private|couldn't be checked)$/.test(done.text),
  `1. then the result ("${done && done.text}")`);
ok(!!done && done.count === "5 threads read in this browser session" && /Logged out/.test(done.title),
  `1. the header says what's checked ("${done && done.count}"; hover: "${done && done.title.slice(0, 60)}…")`);
let r = await rows();
ok(JSON.stringify(r.map((x) => x.id)) === JSON.stringify([A.id, B.id, C.id]) && r.every((x) => /^\d+ new$/.test(x.isNew) && x.untrack),
  `2. the three are listed, most recently read first, with "N new" and "untrack" (${JSON.stringify(r)})`);

// 3. untrack C
await page.click(`#siteTable > [data-fullname="${C.id}"] a.orr-untrack`).catch(() => {});
await page.waitForTimeout(2500);
r = await rows();
const tv = (((await store(ctx, "session", "get", ["threadVisits"])) || {}).threadVisits) || {};
const b3 = await box();
ok(!r.some((x) => x.id === C.id) && !has(tv, C.id) && has(tv, A.id) && /^All 4 checked · 2 with new comments/.test(b3.text) && /^4 threads read/.test(b3.count),
  `3. "untrack" removes the row (${!r.some((x) => x.id === C.id)}) and the record (${!has(tv, C.id)}); the box: "${b3.text}"; the header: "${b3.count}"`);

// 4. A's thread in-page, then Back
await page.click(`#siteTable > [data-fullname="${A.id}"] a.comments`).catch(() => {});
await page.waitForSelector(".commentarea", { timeout: 40000 }).catch(() => {});
await page.waitForTimeout(3000);
threadAsks = 0;
await page.goBack().catch(() => {});
await waitRebuilt(".orr-read-status");
await waitDone(30000);
r = await rows();
ok(JSON.stringify(r.map((x) => x.id)) === JSON.stringify([B.id]) && threadAsks === 0,
  `4. Back from A's thread: A is gone, B stays (${JSON.stringify(r.map((x) => x.id))}), nothing asked again (${threadAsks} thread pages)`);

// 5. a link to /read/ in a listing, in-page
await page.goto(R + "/r/pics/", { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
await page.waitForSelector("html.orr-rebuilt #siteTable .thing.link", { timeout: 40000 }).catch(() => {});
await page.waitForTimeout(1000);
await page.evaluate(() => { window.__orrSameDoc = 1; });
await page.evaluate((() => { const a = document.createElement("a"); a.href = "/read/"; a.id = "orr-test-read"; a.textContent = "read"; document.querySelector("#siteTable").prepend(a); a.click(); })).catch(() => {});
await page.waitForFunction(() => location.pathname === "/read/", null, { timeout: 20000 }).catch(() => {});
await waitRebuilt(".orr-read-status");
await waitDone(30000);
r = await rows();
const same = await page.evaluate(() => window.__orrSameDoc === 1);
// (a fresh page asks again; A, a busy thread, may have new comments since you opened it)
ok(same && r.some((x) => x.id === B.id) && !r.some((x) => x.id === C.id || x.id === D.id) && r.every((x) => x.id === B.id || (x.id === A.id && /^\d+ new$/.test(x.isNew))),
  `5. a link to /read/ in r/pics opens it in-page (${same}), listing B and not the untracked C (${JSON.stringify(r)})`);
await ctx.close();
fs.rmSync(profile, { recursive: true, force: true });

// ---------------- B. a stand-in login, /api/info answered here
const X = "t3_orrrdx1", Y = "t3_orrrdy2", Z = "t3_orrrdz3";
const fake = (name, n) => ({ kind: "t3", data: { name, id: name.slice(3), title: "orr check thread " + name, permalink: `/r/orrtest/comments/${name.slice(3)}/orr_check/`,
  url: `https://www.reddit.com/r/orrtest/comments/${name.slice(3)}/orr_check/`, subreddit: "orrtest", subreddit_name_prefixed: "r/orrtest", author: "orr_someone",
  num_comments: n, score: 5, ups: 5, created_utc: now() - 86400, domain: "self.orrtest", is_self: true, thumbnail: "self", selftext: "", over_18: false } });
for (const refuse of [false, true]) {
  profile = fs.mkdtempSync(path.join(os.tmpdir(), "orr-read-"));
  ctx = await launch(profile);
  const infoAsks = [];
  threadAsks = 0;
  await ctx.route((u) => u.hostname === "www.reddit.com" && /\/api\/me\.json$/.test(u.pathname), (route) => route.fulfill({ status: 200, contentType: "application/json",
    body: JSON.stringify({ name: "orr_test_user", link_karma: 1, comment_karma: 2, modhash: "", has_mail: false, inbox_count: 0, created_utc: 1.6e9 }) }));
  await ctx.route((u) => u.hostname === "www.reddit.com" && /^\/api\/info(\.json)?$/.test(u.pathname), (route) => {
    const ids = (new URL(route.request().url()).searchParams.get("id") || "").split(",");
    infoAsks.push(ids);
    if (refuse) return route.fulfill({ status: 403, contentType: "text/html", body: "<html><body>blocked</body></html>" });
    const kids = ids.map((id) => (id === X ? fake(X, 9) : id === Y ? fake(Y, 10) : null)).filter(Boolean);
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ kind: "Listing", data: { children: kids, after: null, before: null } }) });
  });
  await ctx.route((u) => u.hostname === "www.reddit.com" && /\/comments\//.test(u.pathname), (route) => { threadAsks++; route.continue(); });
  page = await ctx.newPage();
  if (CHROMIUM) await page.waitForTimeout(1000);
  const T2 = now();
  await store(ctx, "local", "set", { threadVisits: { [X]: { t: T2 - 600, c: 5 }, [Y]: { t: T2 - 1200, c: 10 }, [Z]: { t: T2 - 1800, c: 1 } } });
  await page.goto(R + "/read/", { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
  await waitRebuilt(".orr-read-status");
  await waitDone(60000);
  const bb = await box();
  const rb = await rows();
  console.log(refuse ? "B (refused)" : "B", "info asks:", JSON.stringify(infoAsks), "| thread pages:", threadAsks, "| box:", bb && bb.text, "| rows:", JSON.stringify(rb));
  if (!refuse) {
    ok(infoAsks.length === 1 && infoAsks[0].length === 3 && threadAsks === 0, `B. logged in: one /api/info request for the 3 records (${JSON.stringify(infoAsks)}), no thread page read (${threadAsks})`);
    ok(JSON.stringify(rb) === JSON.stringify([{ id: X, isNew: "4 new", untrack: true }]) && /^All 3 checked · 1 with new comments · 1 deleted or private$/.test(bb && bb.text) && !!bb && bb.count === "3 threads read in the last 7 days",
      `B. one listed with "4 new"; the box: "${bb && bb.text}"; the header: "${bb && bb.count}"`);
  } else {
    ok(infoAsks.length >= 1 && threadAsks >= 3 && !!bb && !bb.busy, `B. /api/info refused: it reads the threads' pages instead (${threadAsks} asked), and finishes ("${bb && bb.text}")`);
  }
  await ctx.close();
  fs.rmSync(profile, { recursive: true, force: true });
}
console.log(fails.length ? `\n${fails.length} FAILED` : "\nALL PASS");
process.exit(fails.length ? 1 : 0);
