// PR #46 (dirkaw), logged out: the "read" page checks each thread at its full address, one request
// instead of a redirect and a page. Made-up threads answered by this check, plus one real thread.
// Firefox (CHROMIUM=1: Chromium).
//  1. Records without an address (from before the PR): the first batch asks the short /comments/<id>/,
//     except a record that has one (its full address).
//  2. After the batch each record it answered has its address (p: "test/thread_N"), in place: the
//     records' order, times and counts are as before; the ones not checked yet have none.
//  3. Reloaded: the same 20 are asked at their full addresses.
//  4. "check 20 more", Esc while the third is being asked: the two answered get their address, the
//     dropped one and the rest don't.
//  5. A real thread opened logged out is recorded with its address; the "read" page then asks for it
//     once, at that address, and Reddit answers 200 (no 301 first).
//   node read-address-check.mjs <ext-dir> <out-dir>     Exits non-zero on failure.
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

const N = 25;
const ids = Array.from({ length: N }, (_, i) => "ra" + String(i).padStart(3, "0"));
const T = Math.floor(Date.now() / 1000);
const short = (id) => "/comments/" + id + "/";
const full = (id) => "/r/test/comments/" + id + "/thread_" + ids.indexOf(id) + "/";
let delayMs = 0, asks = [], onAsk = null;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "orr-readaddr-"));
const ctx = await launch(profile);
await ctx.route((u) => u.hostname === "www.reddit.com" && /\/comments\/ra\d{3}\//.test(u.pathname) && !/\.json$/.test(u.pathname), async (route) => {
  const p = new URL(route.request().url()).pathname;
  const id = /\/comments\/(ra\d{3})\//.exec(p)[1];
  const i = ids.indexOf(id);
  asks.push(p);
  if (onAsk) onAsk(asks.length);
  if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
  const html = `<!doctype html><html><head><title>t</title></head><body><shreddit-post id="t3_${id}" permalink="/r/test/comments/${id}/thread_${i}/" ` +
    `content-href="https://www.reddit.com/r/test/comments/${id}/thread_${i}/" post-title="Made-up thread ${i}" author="someone" subreddit-name="test" ` +
    `subreddit-prefixed-name="r/test" domain="self.test" post-type="text" score="5" comment-count="${100 + (i % 2)}" ` +
    `created-timestamp="2026-12-16T10:00:00.000000+0000"></shreddit-post></body></html>`;
  await route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: html,
    headers: { "x-ratelimit-remaining": "200", "x-ratelimit-reset": "300", "x-ratelimit-used": "5" } }).catch(() => {});
});
// the real thread's page, as the add-on asks for it (and what Reddit answers)
const real = { asked: [], answers: [] };
let realId = null;
await ctx.route((u) => !!realId && u.hostname === "www.reddit.com" && u.pathname.includes("/comments/" + realId), (route) => {
  if (route.request().resourceType() !== "document") real.asked.push(new URL(route.request().url()).pathname);
  return route.fallback();
});
ctx.on("response", (res) => { if (realId && res.url().includes("/comments/" + realId) && res.request().resourceType() !== "document")
  real.answers.push(res.status() + " " + new URL(res.url()).pathname); });

const page = await ctx.newPage();
const rebuilt = () => page.waitForSelector("html.orr-rebuilt #siteTable .thing.link", { timeout: 40000 }).then(() => true).catch(() => false);
for (let i = 0; i < 2; i++) { // (Reddit's first-visit check)
  await page.goto(R + "/r/AskReddit/", { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
  if (await rebuilt()) break;
}
if (await page.evaluate(() => /Prove your humanity/i.test(document.body.innerText)).catch(() => false)) {
  console.log("NOT TESTED: Reddit showed its CAPTCHA (never solve it)"); await ctx.close(); process.exit(1);
}
// seeded in a jumbled order (neither by time nor by id), so "in place" can be told from re-sorted
const order = ids.map((_, i) => (i * 7) % N).map((i) => ids[i]);
const seed = Object.fromEntries(order.map((id) => ["t3_" + id, { t: T - 60 * (ids.indexOf(id) + 1), c: 100 }]));
seed["t3_ra000"].p = "test/thread_0"; // (one record that has its address already)
await store(ctx, "session", "set", { threadVisits: seed });
const visits = async () => (((await store(ctx, "session", "get", ["threadVisits"])) || {}).threadVisits) || {};
const before = Object.keys(await visits());
const idle = (ms = 120000) => page.waitForFunction(() => { const b = document.querySelector(".orr-read-status"); return b && b.textContent && !b.classList.contains("orr-busy"); }, null, { timeout: ms }).catch(() => {});
const boxText = () => page.evaluate(() => (document.querySelector(".orr-read-status") || {}).textContent || "");
const nthAsk = (n) => new Promise((res) => { onAsk = (k) => { if (k >= n) { onAsk = null; res(); } }; });
const openRead = async () => {
  await page.goto(R + "/read/", { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
  await page.waitForSelector("html.orr-rebuilt .orr-read-status", { timeout: 40000 }).catch(() => {});
  await page.waitForTimeout(1500);
  await idle();
  await page.waitForTimeout(2000);
};

// 1.
await openRead();
const first20 = ids.slice(0, 20);
ok(asks.length === 20 && asks[0] === full("ra000") && asks.slice(1).every((p, k) => p === short(first20[k + 1])),
  `1. records without an address are asked at the short one, the one with an address at it (${asks.length}: ${asks.slice(0, 3).join(" ")} …) "${await boxText()}"`);

// 2.
let v = await visits();
ok(first20.every((id, i) => v["t3_" + id] && v["t3_" + id].p === "test/thread_" + i) && ids.slice(20).every((id) => v["t3_" + id] && !("p" in v["t3_" + id])),
  `2. the 20 answered have their address, the 5 not checked don't (${JSON.stringify(first20.slice(0, 3).map((id) => v["t3_" + id]))} … ${JSON.stringify(v["t3_ra020"])})`);
ok(JSON.stringify(Object.keys(v)) === JSON.stringify(before) && ids.every((id) => v["t3_" + id].t === seed["t3_" + id].t && v["t3_" + id].c === 100),
  `2. in place: same order, times and counts (${Object.keys(v).slice(0, 4).join(",")} … vs ${before.slice(0, 4).join(",")})`);

// 3.
asks = [];
await openRead();
ok(asks.length === 20 && asks.every((p, k) => p === full(first20[k])), `3. reloaded, the 20 are asked at their full addresses (${asks.length}: ${asks.slice(0, 2).join(" ")} …)`);

// 4.
delayMs = 1500;
const at = nthAsk(23);
await page.click(".orr-read-status a.orr-read-more").catch(() => {});
await Promise.race([at, page.waitForTimeout(40000)]);
await page.waitForTimeout(300);
await page.keyboard.press("Escape");
await page.waitForTimeout(3000);
delayMs = 0;
v = await visits();
ok(asks.length === 23 && asks.slice(20).every((p, k) => p === short(ids[20 + k])), `4. the next batch asks the rest at the short address (${asks.slice(20).join(" ")})`);
ok(v.t3_ra020.p === "test/thread_20" && v.t3_ra021.p === "test/thread_21" && ["ra022", "ra023", "ra024"].every((id) => !("p" in v["t3_" + id])),
  `4. stopped by Esc: the two answered get their address, the dropped one and the rest don't (${JSON.stringify(["ra020", "ra021", "ra022", "ra023"].map((id) => v["t3_" + id].p || null))}) "${await boxText()}"`);
ok(JSON.stringify(Object.keys(v)) === JSON.stringify(before), `4. still in place`);

// 5. a real thread
await page.goto(R + "/r/AskReddit/", { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
await rebuilt();
const href = await page.evaluate(() => { const t = document.querySelector("#siteTable > .thing.link:not(.stickied) a.comments"); return t ? t.getAttribute("href") : ""; });
realId = (/\/comments\/([a-z0-9]+)\//.exec(href || "") || [])[1] || null;
await page.click("#siteTable > .thing.link:not(.stickied) a.comments").catch(() => {});
await page.waitForFunction(() => /\/comments\//.test(location.pathname) && document.querySelector(".commentarea"), null, { timeout: 40000 }).catch(() => {});
await page.waitForTimeout(2500);
v = await visits();
const rec = realId && v["t3_" + realId];
const path5 = new URL(page.url()).pathname;
ok(!!rec && typeof rec.p === "string" && path5.startsWith("/r/" + rec.p.split("/")[0] + "/comments/" + realId + "/" + rec.p.split("/")[1] + "/"),
  `5. the real thread's record has its address (${JSON.stringify(rec)}; ${path5})`);
real.asked = []; real.answers = []; asks = [];
await openRead();
console.log(`  5. asked ${JSON.stringify(real.asked)}; answers ${JSON.stringify(real.answers)}`);
ok(real.asked.length === 1 && !!rec && real.asked[0] === "/r/" + rec.p.split("/")[0] + "/comments/" + realId + "/" + rec.p.split("/")[1] + "/",
  `5. the "read" page asks for it once, at its full address (${real.asked.join(" ")})`);
ok(!real.answers.some((a) => /^30\d/.test(a)) && (real.answers.length === 0 || real.answers.every((a) => /^200 /.test(a))),
  `5. Reddit answers 200, no redirect (${real.answers.join(", ") || "(the browser reported no response for the add-on's request)"})`);

await ctx.close();
fs.rmSync(profile, { recursive: true, force: true });
console.log(fails.length ? `\n${fails.length} FAILED` : "\nALL PASS");
process.exit(fails.length ? 1 : 0);
