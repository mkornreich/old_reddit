// "Hide posts you've seen" (issue #16, 2026-12-15). Logged out (fresh profile), Firefox (temporary
// add-on) or Chromium (CHROMIUM=1), on a listing whose order holds for a few minutes:
//  1. the option is off by default; the Options page switches it on;
//  2. a post at least half on screen for a second is noted as seen; posts below the screen aren't;
//     logged out, the note is in the browser session's memory, not on disk;
//  3. in the same visit (a post opened in-page and Back; a reload) nothing is hidden;
//  4. a new visit (a new tab) hides the posts seen before, says so ("N posts you've seen are
//     hidden — show"), and "show" brings them back; posts not seen stay;
//  5. a seen post you opened that has new comments stays, with "N new";
//  6. with the option off, nothing is hidden and nothing more is noted;
//  7. "Clear read threads and subreddit visits" deletes the seen posts too.
//   node seen-check.mjs <ext-dir> <out-dir> [<listing url>]      Exits non-zero on failure.
import "./hidden-display.mjs"; // keep browser windows off the desktop (Wayland)
import { firefox, chromium } from "playwright";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const [extDir, outDir, listArg] = process.argv.slice(2);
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
const has = (o, k) => !!o && Object.prototype.hasOwnProperty.call(o, k);

const LIST = listArg || R + "/r/pics/top/?t=week";
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "orr-seen-"));
const ctx = await launch(profile);
let page = await ctx.newPage();
page.on("console", (m) => { if (/Classic Layout/.test(m.text())) console.log("console:", m.text().slice(0, 200)); });
async function waitListing(p = page) {
  await p.waitForSelector("html.orr-rebuilt #siteTable .thing.link", { timeout: 40000 }).catch(() => {});
  await p.waitForTimeout(1500);
}
// the listing's posts: id, shown or hidden, at least half on screen, "N new"
const posts = (p = page) => p.evaluate(() => Array.from(document.querySelectorAll("#siteTable > .thing.link[data-fullname]")).map((t) => {
  const r = t.getBoundingClientRect(), vis = Math.max(0, Math.min(r.bottom, innerHeight) - Math.max(r.top, 0));
  return { id: t.getAttribute("data-fullname"), hidden: t.offsetParent === null, half: r.height > 0 && vis >= r.height / 2,
    below: r.top >= innerHeight, comments: +t.getAttribute("data-comments") || 0, isNew: !!t.querySelector(".orr-newcount"), permalink: t.getAttribute("data-permalink") };
}));
const banner = (p = page) => p.evaluate(() => { const b = document.getElementById("orr-filtered-bar"); return b ? b.textContent.replace(/\s+/g, " ").trim() : ""; });
const seenNow = async () => { const s = await store(ctx, "session", "get", ["seenPosts"]); return (s && s.seenPosts) || {}; };
const toggle = (on) => options(ctx, `() => { const el = document.getElementById("hideSeen"); if (!el) return "no toggle"; if (el.checked !== ${on}) el.click(); return el.checked; }`);
const visitAnew = async () => { // a new tab: a new visit
  const old = page;
  page = await ctx.newPage();
  await old.close();
  await page.goto(LIST, { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
  await waitListing();
};

for (let i = 0; i < 2; i++) { // (Reddit's first-visit check)
  await page.goto(R + "/r/pics/", { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
  if (await page.waitForSelector("html.orr-rebuilt #siteTable .thing.link", { timeout: 40000 }).then(() => true).catch(() => false)) break;
}
if (await page.evaluate(() => /Prove your humanity/i.test(document.body.innerText)).catch(() => false)) {
  console.log("NOT TESTED: Reddit showed its CAPTCHA (never solve it)");
  await ctx.close(); process.exit(1);
}

// 1. off by default; the Options page switches it on
const before = await options(ctx, `() => { const el = document.getElementById("hideSeen"); return el ? el.checked : "no toggle"; }`);
ok(before === false, `1. "Hide posts you've seen" is off by default (${before})`);
const on = await toggle(true);
ok(on === true, `1. the Options page switches it on (${on})`);
await page.bringToFront();

// 2. what's on screen for a second is noted; what's below isn't
await page.goto(LIST, { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
await waitListing();
await page.evaluate(() => window.scrollTo(0, 0));
await page.waitForTimeout(4500); // (a second on screen, then the note is written within 2 s)
const first = await posts();
const shown = first.filter((x) => x.half && !x.hidden).map((x) => x.id);
const below = first.filter((x) => x.below).map((x) => x.id);
let seen = await seenNow();
ok(shown.length >= 3 && shown.every((id) => seen[id]), `2. the ${shown.length} posts on screen are noted as seen (${shown.filter((id) => seen[id]).length} noted)`);
ok(below.length > 0 && below.every((id) => !seen[id]), `2. the ${below.length} posts below the screen aren't (${below.filter((id) => seen[id]).length} noted)`);
const loc = await store(ctx, "local", "get", ["seenPosts", "keptSeenPosts"]);
ok(!has(loc, "seenPosts") && !has(loc, "keptSeenPosts"), `2. logged out, they're in the session's memory, not on disk (${JSON.stringify(Object.keys(loc || {}))})`);

// 3. the same visit: a post and Back, a reload — nothing hidden
const target = first.find((x) => x.half && x.permalink);
await page.evaluate((href) => { const a = document.createElement("a"); a.id = "orr-check-link"; a.href = href; a.textContent = "x"; document.querySelector("#siteTable").prepend(a); }, target.permalink);
await page.click("#orr-check-link");
await page.waitForSelector(".commentarea", { timeout: 30000 }).catch(() => {});
await page.waitForTimeout(1500);
await page.goBack();
await waitListing();
let now = await posts();
ok(now.length > 0 && now.every((x) => !x.hidden) && !(await banner()), `3. Back from a post in the same visit: nothing hidden (${now.filter((x) => x.hidden).length} hidden, banner "${await banner()}")`);
await page.reload({ waitUntil: "domcontentloaded" }).catch(() => {});
await waitListing();
now = await posts();
ok(now.length > 0 && now.every((x) => !x.hidden), `3. a reload is the same visit: nothing hidden (${now.filter((x) => x.hidden).length} hidden)`);

// 4. a new visit hides what was seen before
seen = await seenNow();
await visitAnew();
now = await posts();
const seenHere = now.filter((x) => seen[x.id]), unseenHere = now.filter((x) => !seen[x.id]);
const b4 = await banner();
await page.screenshot({ path: path.join(outDir, "new-visit.png") }).catch(() => {});
ok(seenHere.length >= 3 && seenHere.every((x) => x.hidden), `4. a new visit hides the ${seenHere.length} posts seen before (${seenHere.filter((x) => x.hidden).length} hidden)`);
ok(unseenHere.length > 0 && unseenHere.every((x) => !x.hidden), `4. the ${unseenHere.length} posts not seen stay (${unseenHere.filter((x) => x.hidden).length} hidden)`);
ok(new RegExp("^" + seenHere.length + " posts you've seen are hidden — show$").test(b4), `4. the banner says so ("${b4}")`);
await page.click("#orr-filtered-bar .orr-filtered-toggle").catch(() => {});
await page.waitForTimeout(500);
now = await posts();
ok(now.filter((x) => seen[x.id]).every((x) => !x.hidden) && /re-hide$/.test(await banner()), `4. "show" brings them back ("${await banner()}")`);

// 5. a seen post you opened that has new comments stays
const pick = seenHere.find((x) => x.comments > 1);
if (!pick) console.log("NOT TESTED 5. no seen post with comments");
else {
  const tv = ((await store(ctx, "session", "get", ["threadVisits"])) || {}).threadVisits || {};
  const vp = ((await store(ctx, "session", "get", ["visitedPosts"])) || {}).visitedPosts || {};
  tv[pick.id] = { t: Math.floor(Date.now() / 1000) - 3600, c: pick.comments - 1 };
  vp[pick.id] = Math.floor(Date.now() / 1000) - 3600;
  await store(ctx, "session", "set", { threadVisits: tv, visitedPosts: vp });
  await visitAnew();
  now = await posts();
  const p5 = now.find((x) => x.id === pick.id);
  ok(!!p5 && !p5.hidden && p5.isNew, `5. a seen post you opened that has new comments stays, with "N new" (${JSON.stringify(p5 && { hidden: p5.hidden, isNew: p5.isNew })})`);
}

// 6. off: nothing hidden, nothing more noted
const off = await toggle(false);
await page.bringToFront();
await visitAnew();
now = await posts();
const count6 = Object.keys(await seenNow()).length;
await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight / 3));
await page.waitForTimeout(4000);
const count6b = Object.keys(await seenNow()).length;
ok(off === false && now.length > 0 && now.every((x) => !x.hidden), `6. switched off, nothing is hidden (${now.filter((x) => x.hidden).length} hidden)`);
ok(count6b === count6, `6. …and nothing more is noted as seen (${count6} → ${count6b})`);

// 7. "Clear read threads and subreddit visits" deletes the seen posts too
await options(ctx, `() => { document.getElementById("clear-read-btn").click(); return "ok"; }`);
const left = Object.keys(await seenNow()).length;
ok(left === 0, `7. "Clear read threads and subreddit visits" deletes the seen posts (${left} left)`);

await ctx.close();
fs.rmSync(profile, { recursive: true, force: true });
console.log(fails.length ? `\n${fails.length} FAILED` : "\nALL PASS");
process.exit(fails.length ? 1 : 0);
