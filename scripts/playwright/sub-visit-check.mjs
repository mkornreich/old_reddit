// PR #47 (dirkaw): "since last visit" right after Reddit's browser check. Reddit sometimes checks
// a browser before a page: the page goes to ?solution=…&js_challenge=1 and loads again, a new
// document without the visit notes the first copy put on its history entry. Before the PR the
// first copy wrote the subreddit's visit (subVisits) as soon as it started, so the second copy took
// that as your previous visit: "since last visit (2 seconds ago)", the real one lost. Now the visit
// is written once the listing has come. Real Reddit, logged out (records in storage.session);
// Firefox (CHROMIUM=1: Chromium). Each first page of a fresh profile is where Reddit checks the
// browser, if it does (Firefox's fresh profiles got it every time on 2026-12-19); the check says
// whether it ran. (Plain Chromium usually gets Reddit's CAPTCHA there instead: never solved; the
// page is loaded again, and 1 and 3 then run without the browser check.)
//  1. A fresh profile whose session says r/technology was last visited 3 days ago: its top
//     listing, the profile's first page, says "since last visit (3 days ago)"; once the listing
//     is shown, the visit is recorded (now).
//  2. A listing that can't be loaded (its requests refused here): Reddit's own page, and no visit
//     recorded for it.
//  3. A fresh profile with no visits: r/technology top, its first page, says "since last visit"
//     with no time.
//   node sub-visit-check.mjs <ext-dir> <out-dir>     Exits non-zero on failure.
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

const docs = []; // pages loaded, to tell whether Reddit's browser check ran (?…js_challenge=1)
async function freshSession(seed) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "orr-subv-"));
  const ctx = await launch(profile);
  ctx.on("request", (req) => { if (req.resourceType() === "document" && /^https:\/\/www\.reddit\.com\//.test(req.url())) docs.push(req.url()); });
  if (seed) await store(ctx, "session", "set", { subVisits: seed });
  const page = ctx.pages()[0] || (await ctx.newPage());
  const logs = [];
  page.on("console", (m) => { if (/Classic Layout/.test(m.text())) logs.push(m.text()); });
  return { ctx, page, logs, profile };
}
const close = async (s) => { await s.ctx.close().catch(() => {}); fs.rmSync(s.profile, { recursive: true, force: true }); };
const captcha = (page) => page.evaluate(() => /Prove your humanity/i.test(document.body ? document.body.innerText : "")).catch(() => false);
const sinceItem = (page) => page.evaluate(() => { const a = Array.from(document.querySelectorAll(".content a")).find((x) => /since last visit/.test(x.textContent)); return a ? a.textContent.trim() : null; });
const subVisits = async (ctx) => ((await store(ctx, "session", "get", ["subVisits"])) || {}).subVisits || {};
async function firstTop(s) {
  docs.length = 0;
  await s.page.goto(R + "/r/technology/top/", { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
  await s.page.waitForSelector("html.orr-rebuilt #siteTable .thing.link", { timeout: 60000 }).catch(() => {});
  await s.page.waitForTimeout(1500);
  if (await captcha(s.page)) { // (plain Chromium gets it on a fresh profile's first page, then later pages load: not the browser check, but the rest is tested)
    console.log("  (Reddit showed its CAPTCHA on the first page: never solved; loading the page again)");
    captchaSeen = true;
    await s.page.goto(R + "/r/technology/top/", { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
    await s.page.waitForSelector("html.orr-rebuilt #siteTable .thing.link", { timeout: 60000 }).catch(() => {});
    await s.page.waitForTimeout(1500);
    if (await captcha(s.page)) { console.log("NOT TESTED: Reddit showed its CAPTCHA again (never solve it)"); await close(s); process.exit(1); }
  }
  const checked = docs.some((u) => /js_challenge=1/.test(u));
  return { checked, said: await sinceItem(s.page), how: checked ? "after Reddit's browser check" : "Reddit didn't check the browser this time" };
}
let anyCheck = false, captchaSeen = false;

// 1.
const now = Math.floor(Date.now() / 1000);
let s = await freshSession({ technology: now - 3 * 86400 });
let r = await firstTop(s);
anyCheck = anyCheck || r.checked;
console.log("  1.", JSON.stringify(r), JSON.stringify(docs.map((u) => u.replace(R, "").slice(0, 70))));
ok(/^since last visit \(3 days ago\)$/.test(r.said || ""), `1. a visit 3 days ago, the profile's first page: "${r.said}" (${r.how})`);
let sv = await subVisits(s.ctx);
ok(sv.technology >= now - 5 && sv.technology <= Math.floor(Date.now() / 1000) + 5, `1. once the listing is shown, the visit is recorded (${sv.technology ? Math.floor(Date.now() / 1000) - sv.technology + " s ago" : "none"})`);
await s.page.screenshot({ path: path.join(outDir, "since-3-days.png") }).catch(() => {});

// 2.
await s.ctx.route((u) => u.hostname === "www.reddit.com" && /pics/i.test(u.pathname + u.search), (route) =>
  route.request().resourceType() === "document" ? route.continue() : route.fulfill({ status: 403, contentType: "text/plain", body: "refused by the check" }));
s.logs.length = 0;
await s.page.goto(R + "/r/pics/", { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
for (let i = 0; i < 40 && !s.logs.some((l) => /showing Reddit's own page/.test(l)); i++) await s.page.waitForTimeout(1000);
sv = await subVisits(s.ctx);
console.log("  2.", JSON.stringify(s.logs.slice(0, 3)), JSON.stringify(Object.keys(sv)));
ok(s.logs.some((l) => /couldn't load the listing/.test(l)) && !has(sv, "pics"), `2. a listing that can't be loaded: Reddit's own page, no visit recorded (${Object.keys(sv).join(",")})`);
await close(s);

// 3.
s = await freshSession(null);
r = await firstTop(s);
anyCheck = anyCheck || r.checked;
console.log("  3.", JSON.stringify(r), JSON.stringify(docs.map((u) => u.replace(R, "").slice(0, 70))));
ok(r.said === "since last visit", `3. no visits, the profile's first page: "${r.said}" (${r.how})`);
await close(s);

if (!anyCheck) console.log((captchaSeen ? "NOTE: Reddit showed its CAPTCHA instead; " : "NOTE: ") + "Reddit checked neither first page, so 1 and 3 don't show the PR's case this run (they pass on builds without it too)");
console.log(fails.length ? `\n${fails.length} FAILED` : "\nALL PASS");
process.exit(fails.length ? 1 : 0);
