// Reddit's rate limits don't drop you to new Reddit (2026-12-01: the user's r/nyc thread showed
// new Reddit; their console had 429s for me.json, the thread's .json and the sub's old page).
// Reddit counts requests per minute on two sides: the OLD site (.json, /api/…, /r/a+b/; 100 a
// minute) and NEW Reddit's pages and partials (225), and says what's left in x-ratelimit-*
// headers. Logged in, the add-on reads the old site. Simulated here by routing, logged out
// (Firefox; CHROMIUM=1 for the Chromium build):
//  1. the old site out (every old-site request → 429, remaining 0): a thread is still rebuilt
//     (from new Reddit's HTML), with no "showing Reddit's own page" in the console;
//  2. me.json, refused while out, is asked again once the minute is over and the account
//     header comes back (a stand-in me.json: "orr_test_user");
//  3. a reload while still out sends no .json at all (straight to the HTML), and is rebuilt;
//  4. a subreddit listing while out is rebuilt within a few seconds (no retry loop);
//  5. the new site nearly spent (a thread page saying 10 requests left): no "load more" by
//     itself — the first screen keeps its links and reading on loads none — but a click does.
//   node rate-limit-check.mjs <ext-dir> <out-dir>       Exits non-zero on failure.
import "./hidden-display.mjs"; // keep browser windows off the desktop (Wayland)
import { firefox, chromium } from "playwright";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const [extDir, outDir] = process.argv.slice(2);
fs.mkdirSync(outDir, { recursive: true });
const THREAD = "https://www.reddit.com/r/nyc/comments/1ya5290/mamdani_administration_plans_nyc_school_budget/";
const LISTING = "https://www.reddit.com/r/nyc/";
const CHROMIUM = process.env.CHROMIUM === "1";
const PORT = 6000 + Math.floor(Math.random() * 1000);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "orr-rl-"));
const ctx = CHROMIUM ? await chromium.launchPersistentContext(profile, { channel: "chromium", headless: false, viewport: { width: 1400, height: 900 },
  args: [`--disable-extensions-except=${path.resolve(extDir)}`, `--load-extension=${path.resolve(extDir)}`, "--window-position=-3000,0"] })
  : await firefox.launchPersistentContext(profile, { headless: false, viewport: { width: 1400, height: 900 }, args: ["-start-debugger-server", String(PORT)],
  firefoxUserPrefs: { "devtools.debugger.remote-enabled": true, "devtools.debugger.prompt-connection": false, "devtools.chrome.enabled": true, "xpinstall.signatures.required": false } });
function rdpInstall(dir) { return new Promise((resolve, reject) => { const sock = net.connect(PORT, "127.0.0.1"); let buf = Buffer.alloc(0), step = 0;
  const send = (o) => { const s = JSON.stringify(o); sock.write(Buffer.byteLength(s) + ":" + s); };
  sock.on("data", (d) => { buf = Buffer.concat([buf, d]); for (;;) { const c = buf.indexOf(58); if (c < 0) return; const len = parseInt(buf.subarray(0, c).toString(), 10); if (buf.length < c + 1 + len) return;
    const msg = JSON.parse(buf.subarray(c + 1, c + 1 + len).toString("utf8")); buf = buf.subarray(c + 1 + len);
    if (step === 0) { step = 1; send({ to: "root", type: "getRoot" }); } else if (step === 1 && msg.addonsActor) { step = 2; send({ to: msg.addonsActor, type: "installTemporaryAddon", addonPath: dir }); }
    else if (step === 2 && (msg.addon || msg.error)) { sock.end(); msg.error ? reject(new Error(msg.error)) : resolve(msg.addon); } } }); sock.on("error", reject); }); }
for (let i = 0; !CHROMIUM && i < 20; i++) { try { await rdpInstall(path.resolve(extDir)); break; } catch (e) { if (i === 19) throw e; await new Promise((r) => setTimeout(r, 500)); } }

const fails = [];
const ok = (cond, msg) => { if (!cond) fails.push(msg); console.log((cond ? "PASS " : "FAIL ") + msg); };
const page = await ctx.newPage();
const logs = [];
page.on("console", (m) => { const t = m.text(); if (/Classic Layout for Reddit/.test(t)) logs.push(t); });
const oldSite = (u) => { const p = new URL(u).pathname; return /\.json$|^\/api\/|^\/r\/[^/]+\+[^/]/.test(p); };
// the old site's state, as the routes answer it
const sim = { out: true, resetSec: 4, meOk: false, siteLeft: null };
const seen = { json: 0, me: 0, oldsub: 0, more: 0 };
await ctx.route((u) => u.hostname === "www.reddit.com", async (route) => {
  const u = route.request().url();
  const p = new URL(u).pathname;
  if (oldSite(u)) {
    if (/\/api\/me\.json$/.test(p)) seen.me++; else if (/\.json$/.test(p)) seen.json++; else if (/\+/.test(p)) seen.oldsub++;
    if (/\/api\/me\.json$/.test(p) && sim.meOk) {
      return route.fulfill({ status: 200, contentType: "application/json", headers: { "x-ratelimit-remaining": "99", "x-ratelimit-reset": "50" },
        body: JSON.stringify({ name: "orr_test_user", link_karma: 1, comment_karma: 2, modhash: "", has_mail: false, inbox_count: 0, created_utc: 1.6e9 }) });
    }
    if (sim.out) return route.fulfill({ status: 429, contentType: "text/html", headers: { "retry-after": "0", "x-ratelimit-remaining": "0", "x-ratelimit-used": "100", "x-ratelimit-reset": String(sim.resetSec) }, body: "<html><body>Too Many Requests</body></html>" });
    return route.continue();
  }
  if (/\/more-comments\//.test(p)) seen.more++;
  if (sim.siteLeft != null && route.request().resourceType() !== "document" && !/more-comments/.test(p)) {
    // a new-site partial / page fetched by the add-on: say only siteLeft are left this minute
    const res = await route.fetch().catch(() => null);
    if (!res) return route.continue();
    return route.fulfill({ response: res, headers: Object.assign({}, res.headers(), { "x-ratelimit-remaining": String(sim.siteLeft), "x-ratelimit-reset": "50" }) });
  }
  return route.continue();
});
const rebuiltThread = () => page.waitForSelector("html.orr-rebuilt #siteTable .thing.link", { timeout: 40000 }).then(() => true).catch(() => false);

// (Reddit's first-visit browser check runs on a fresh profile's first page — a document the
// add-on can't rebuild — so pass it on the front page first, with the old site answering)
sim.out = false;
await page.goto("https://www.reddit.com/", { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
await page.waitForSelector("html.orr-rebuilt #siteTable .thing.link", { timeout: 40000 }).catch(() => {});
await page.waitForTimeout(2000);
logs.length = 0;
Object.keys(seen).forEach((k) => { seen[k] = 0; });
sim.out = true;

// 1 + 2: a thread with the old site out
const t0 = Date.now();
await page.goto(THREAD, { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
const r1 = await rebuiltThread();
const shown1 = Date.now() - t0;
await page.waitForTimeout(1500);
const s1 = await page.evaluate(() => ({ comments: document.querySelectorAll(".thing.comment").length, user: (document.querySelector("#header-bottom-right") || {}).textContent || "", li: document.documentElement.classList.contains("orr-logged-in") }));
console.log("thread, old site out:", JSON.stringify(Object.assign({ rebuilt: r1, shownMs: shown1, seen }, s1)), logs);
const blocked = await page.evaluate(() => /Prove your humanity|blocked by network security/i.test(document.body ? document.body.innerText : ""));
if (blocked) { console.log("NOT TESTED: Reddit's CAPTCHA / block page"); await ctx.close(); process.exit(0); }
ok(r1 && s1.comments > 0, `the thread is rebuilt with the old site out (${s1.comments} comments, shown after ${shown1} ms)`);
ok(!logs.some((t) => /showing Reddit's own page/.test(t)), `no "showing Reddit's own page" in the console (${logs.join(" | ") || "none"})`);
sim.meOk = true; // the minute is over: me.json answers now
const meBefore = seen.me;
sim.out = false;
await page.waitForFunction(() => document.documentElement.classList.contains("orr-logged-in") && /orr_test_user/.test((document.querySelector("#header-bottom-right") || {}).textContent || ""), null, { timeout: 15000 }).catch(() => {});
const s2 = await page.evaluate(() => ({ li: document.documentElement.classList.contains("orr-logged-in"), user: ((document.querySelector("#header-bottom-right") || {}).textContent || "").replace(/\s+/g, " ").trim().slice(0, 60) }));
console.log("after the minute:", JSON.stringify(s2), "me.json asked again:", seen.me - meBefore);
ok(s2.li && /orr_test_user/.test(s2.user), `me.json asked again after the minute, and the account header is back ("${s2.user}")`);

// 3: a reload while still out → no .json at all
sim.out = true; sim.meOk = false; sim.resetSec = 30;
await page.goto(THREAD, { waitUntil: "domcontentloaded" }).catch(() => {}); // (this load gets the 429 again and remembers it for 30 s)
await rebuiltThread();
await page.waitForTimeout(1000);
const j0 = seen.json;
const t3 = Date.now();
await page.reload({ waitUntil: "domcontentloaded" }).catch(() => {});
const r3 = await rebuiltThread();
const shown3 = Date.now() - t3;
await page.waitForTimeout(1000);
ok(r3 && seen.json === j0, `a reload while still out is rebuilt (after ${shown3} ms) and asks for no .json (${seen.json - j0})`);

// 4: a listing while out
const t4 = Date.now();
await page.goto(LISTING, { waitUntil: "domcontentloaded" }).catch(() => {});
const r4 = await page.waitForSelector("html.orr-rebuilt #siteTable .thing.link", { timeout: 40000 }).then(() => true).catch(() => false);
const shown4 = Date.now() - t4;
const rows = await page.evaluate(() => document.querySelectorAll("#siteTable .thing.link").length);
ok(r4 && rows > 5 && shown4 < 12000, `a listing while out is rebuilt (${rows} posts, after ${shown4} ms)`);

// 5: the new site nearly spent → no automatic "load more"; a click still loads
sim.out = false; sim.siteLeft = 10;
await page.goto("https://www.reddit.com/r/AskReddit/", { waitUntil: "domcontentloaded" }).catch(() => {});
await page.waitForSelector("html.orr-rebuilt #siteTable .thing.link", { timeout: 40000 }).catch(() => {});
const busy = await page.evaluate(() => { const a = [...document.querySelectorAll("#siteTable .thing.link a.comments")].map((x) => ({ h: x.getAttribute("href"), n: parseInt(x.textContent, 10) || 0 })).sort((x, y) => y.n - x.n)[0]; return a && a.h; });
if (!busy) { ok(false, "found a busy AskReddit thread for the low-budget step"); }
else {
  await page.goto(new URL(busy, "https://www.reddit.com").href, { waitUntil: "domcontentloaded" }).catch(() => {});
  await rebuiltThread();
  await page.waitForSelector(".thing.comment", { timeout: 20000 }).catch(() => {});
  await page.waitForTimeout(2500);
  const m0 = seen.more;
  for (let i = 0; i < 12; i++) { await page.mouse.wheel(0, 600); await page.waitForTimeout(500); }
  await page.waitForTimeout(2000);
  const autoLoads = seen.more - m0;
  const stubs = await page.evaluate(() => document.querySelectorAll(".commentarea a.orr-more[data-partial]").length);
  ok(stubs > 0 && autoLoads === 0, `the new site nearly spent: reading on loads nothing by itself (${autoLoads} loads; ${stubs} "load more" links left)`);
  // a click still loads (an on-screen link: page.click would scroll first)
  const m1 = seen.more;
  const clicked = await page.evaluate(() => {
    const a = [...document.querySelectorAll(".commentarea a.orr-more[data-partial]")].find((x) => { const r = x.getBoundingClientRect(); return r.top > 0 && r.bottom < innerHeight; });
    if (!a) return false; a.click(); return true;
  });
  await page.waitForTimeout(3000);
  ok(clicked && seen.more > m1, `a click on "load more comments" still loads (${seen.more - m1} request${clicked ? "" : "; no link on screen"})`);
}
await page.screenshot({ path: path.join(outDir, "end.png") }).catch(() => {});
await ctx.close();
fs.rmSync(profile, { recursive: true, force: true });
console.log(fails.length ? `\n${fails.length} FAILED` : "\nALL PASS");
process.exit(fails.length ? 1 : 0);
