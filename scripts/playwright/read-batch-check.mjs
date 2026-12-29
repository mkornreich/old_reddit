// PR #44 (dirkaw, issue #43): the "read" page checks threads in batches, logged out. Real Reddit for
// the pages around it; the threads themselves (45 made-up ones, read in the last hour, 15 with new
// comments) are answered by this check, so it can slow them down and say Reddit's allowance is low.
// Firefox (CHROMIUM=1: Chromium).
//  1. /read/ checks the 20 most recently read threads, then stops: "20 of 45 checked · 7 with new
//     comments", "check 20 more"; the header says "45 threads read in this browser session".
//  2. "check 20 more", then Esc while a thread is being asked about: the batch stops at once — that
//     request is dropped (not counted, its row not added), nothing more is asked; "· stopped" and
//     "check 20 more" again.
//  3. "check 20 more" (asking again about the thread Esc dropped), then the box's "stop" link: the same.
//  4. Reddit's allowance low (x-ratelimit-remaining under the add-on's reserve): the batch stops
//     after that answer; the box counts down to the reset ("more in 1:14 min"), every second, with
//     no "check more" link until then.
//  5. A thread read since (opened in-page; it now heads the list, never checked), then a link to
//     /read/ put in the page (the top bar has "saved" in its place now): what was answered lately shows at once, without asking; "check 20 more" for the rest.
//   node read-batch-check.mjs <ext-dir> <out-dir>     Exits non-zero on failure.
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

const N = 45;
const ids = Array.from({ length: N }, (_, i) => "rb" + String(i).padStart(3, "0"));
const hasNew = (i) => i % 3 === 0; // 15 of 45; 7 of the first 20
const BASE = 100;
const T = Math.floor(Date.now() / 1000);
let delayMs = 0, low = false, asks = [], onAsk = null;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "orr-readbatch-"));
const ctx = await launch(profile);
// the made-up threads: a thread page with just its post (what the "read" page reads)
await ctx.route((u) => u.hostname === "www.reddit.com" && /\/comments\/rb\d{3}\//.test(u.pathname) && !/\.json$/.test(u.pathname), async (route) => {
  const id = /\/comments\/(rb\d{3})\//.exec(new URL(route.request().url()).pathname)[1];
  const i = ids.indexOf(id);
  asks.push(id);
  if (onAsk) onAsk(asks.length);
  if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
  const html = `<!doctype html><html><head><title>t</title></head><body><shreddit-post id="t3_${id}" permalink="/r/test/comments/${id}/thread_${i}/" ` +
    `content-href="https://www.reddit.com/r/test/comments/${id}/thread_${i}/" post-title="Made-up thread ${i}" author="someone" subreddit-name="test" ` +
    `subreddit-prefixed-name="r/test" domain="self.test" post-type="text" score="5" comment-count="${BASE + (hasNew(i) ? 4 : 0)}" ` +
    `created-timestamp="2026-12-16T10:00:00.000000+0000"></shreddit-post></body></html>`;
  await route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: html,
    headers: { "x-ratelimit-remaining": low ? "10" : "200", "x-ratelimit-reset": low ? "75" : "300", "x-ratelimit-used": "5" } }).catch(() => {}); // (an aborted one can't be answered)
});
const page = await ctx.newPage();
for (let i = 0; i < 2; i++) { // (Reddit's first-visit check)
  await page.goto(R + "/r/AskReddit/", { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
  if (await page.waitForSelector("html.orr-rebuilt #siteTable .thing.link", { timeout: 40000 }).then(() => true).catch(() => false)) break;
}
if (await page.evaluate(() => /Prove your humanity/i.test(document.body.innerText)).catch(() => false)) {
  console.log("NOT TESTED: Reddit showed its CAPTCHA (never solve it)"); await ctx.close(); process.exit(1);
}
await store(ctx, "session", "set", { threadVisits: Object.fromEntries(ids.map((id, i) => ["t3_" + id, { t: T - 60 * (i + 1), c: BASE }])) });

const box = () => page.evaluate(() => {
  const b = document.querySelector(".orr-read-status"), c = document.querySelector(".orr-read-count");
  return b ? { text: b.textContent, busy: b.classList.contains("orr-busy"), more: (b.querySelector("a.orr-read-more") || {}).textContent || "", stop: !!b.querySelector("a.orr-read-stop"),
    count: c ? c.textContent : "" } : null;
});
const rows = () => page.evaluate(() => Array.from(document.querySelectorAll("#siteTable > .thing.link[data-fullname]"), (t) => t.getAttribute("data-fullname").slice(3)));
const idle = (ms = 120000) => page.waitForFunction(() => { const b = document.querySelector(".orr-read-status"); return b && b.textContent && !b.classList.contains("orr-busy"); }, null, { timeout: ms }).catch(() => {});
const nthAsk = (n) => new Promise((res) => { onAsk = (k) => { if (k >= n) { onAsk = null; res(); } }; });
const checkedOf = (t) => +((/(\d+) of \d+ checked/.exec(t || "") || [])[1] || -1);

// 1. the first batch
asks = [];
await page.goto(R + "/read/", { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
await page.waitForSelector("html.orr-rebuilt .orr-read-status", { timeout: 40000 }).catch(() => {});
await page.waitForTimeout(1500);
await idle();
await page.waitForTimeout(2500); // (nothing more is asked)
let b = await box(), r = await rows();
ok(asks.length === 20 && JSON.stringify(asks) === JSON.stringify(ids.slice(0, 20)), `1. the first batch asks about the 20 most recently read threads (${asks.length}: ${asks.slice(0, 3).join(",")}…)`);
ok(!!b && b.text === "20 of 45 checked · 7 with new comments check 20 more" && b.more === "check 20 more" && !b.busy, `1. then stops: "${b && b.text}"`);
ok(!!b && b.count === "45 threads read in this browser session", `1. the header: "${b && b.count}"`);
ok(JSON.stringify(r) === JSON.stringify(ids.slice(0, 20).filter((_, i) => hasNew(i))), `1. the 7 with new comments are listed, most recently read first (${r.join(",")})`);
await page.screenshot({ path: path.join(outDir, "read-batch-1.png") }).catch(() => {});

// 2. "check 20 more", then Esc while a thread is being asked about
delayMs = 1500;
let at = nthAsk(24);
await page.click(".orr-read-status a.orr-read-more").catch(() => {});
await Promise.race([at, page.waitForTimeout(40000)]);
await page.waitForTimeout(300); // (the 24th is in flight: answered after 1.5 s)
const busyBefore = await box();
await page.keyboard.press("Escape");
await page.waitForTimeout(250);
const right = await box();
await page.waitForTimeout(4000);
b = await box(); r = await rows();
ok(!!busyBefore && busyBefore.busy && busyBefore.stop, `2. while a batch runs, the box has "stop" ("${busyBefore && busyBefore.text}")`);
ok(!!right && !right.busy && / · stopped check 20 more$/.test(right.text), `2. Esc stops it at once: "${right && right.text}"`);
ok(asks.length === 24 && checkedOf(b.text) === 23 && b.text === right.text, `2. the thread in flight isn't counted and nothing more is asked (${asks.length} asked; "${b.text}")`);
ok(JSON.stringify(r) === JSON.stringify(ids.slice(0, 23).filter((_, i) => hasNew(i))), `2. rows for what was answered only (${r.length})`);

// 3. "check 20 more", then the box's "stop" link
at = nthAsk(26);
await page.click(".orr-read-status a.orr-read-more").catch(() => {});
await Promise.race([at, page.waitForTimeout(40000)]);
await page.waitForTimeout(300);
await page.click(".orr-read-status a.orr-read-stop").catch(() => {});
await page.waitForTimeout(3500);
b = await box();
ok(asks.length === 26 && asks[24] === "rb023" && !b.busy && / · stopped check 20 more$/.test(b.text) && checkedOf(b.text) === 24,
  `3. "check 20 more" asks again about the thread Esc dropped, then "stop" stops it the same way (${asks.length} asked; "${b.text}")`);

// 4. Reddit's allowance runs low
delayMs = 0; low = true;
await page.click(".orr-read-status a.orr-read-more").catch(() => {});
await page.waitForTimeout(2500);
const b1 = await box();
await page.waitForTimeout(2200);
const b2 = await box();
const sec = (t) => { const m = /more in (?:(\d+):(\d\d) min|(\d+) s)/.exec(t || ""); return m ? (m[3] != null ? +m[3] : +m[1] * 60 + +m[2]) : -1; };
ok(asks.length === 27 && /^25 of 45 checked · \d+ with new comments\. Paused so that Reddit's rate limit is not exceeded: more in 1:1\d min$/.test(b1.text) && !b1.more && !b1.busy,
  `4. with the allowance low, the batch stops after that answer and counts down (${asks.length} asked; "${b1.text}")`);
ok(sec(b2.text) > 0 && sec(b2.text) <= sec(b1.text) - 2, `4. …every second ("${b2.text}")`);
await page.screenshot({ path: path.join(outDir, "read-batch-limit.png") }).catch(() => {});
low = false;

// 5. a thread read since, then back to the page in-page
await page.evaluate(() => { const a = document.createElement("a"); a.href = "/r/test/comments/rb044/thread_44/"; a.id = "orr-test-open"; a.textContent = "open"; document.querySelector(".content").prepend(a); });
await page.click("#orr-test-open").catch(() => {});
await page.waitForFunction(() => /\/comments\/rb044\//.test(location.pathname) && document.querySelector(".commentarea"), null, { timeout: 40000 }).catch(() => {});
await page.waitForTimeout(2000);
const visits = (((await store(ctx, "session", "get", ["threadVisits"])) || {}).threadVisits) || {};
const v44 = visits["t3_rb044"];
const asked5 = asks.length;
await page.evaluate(() => { const a = document.createElement("a"); a.href = "/read/"; a.id = "orr-test-read"; a.textContent = "read"; (document.querySelector("#siteTable") || document.body).prepend(a); a.click(); });
await page.waitForFunction(() => location.pathname === "/read/" && document.querySelector(".orr-read-status"), null, { timeout: 40000 }).catch(() => {});
await page.waitForTimeout(3000);
b = await box(); r = await rows();
const answered = ids.slice(0, 25).filter((_, i) => hasNew(i));
ok(!!v44 && v44.t >= T, `5. the thread opened in-page is recorded as just read (${JSON.stringify(v44)})`);
ok(asks.length === asked5 && JSON.stringify(r) === JSON.stringify(answered) && !b.busy && /check 20 more$/.test(b.text),
  `5. back on the page, what was answered shows at once (${r.length} rows of ${answered.length}), nothing is asked about (${asks.length - asked5}), "check 20 more" for the rest ("${b.text}")`);

await ctx.close();
fs.rmSync(profile, { recursive: true, force: true });
console.log(fails.length ? `\n${fails.length} FAILED` : "\nALL PASS");
process.exit(fails.length ? 1 : 0);
