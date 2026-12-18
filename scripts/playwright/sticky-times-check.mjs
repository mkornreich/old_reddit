// PR #45 (dirkaw), logged out: stickies get their post time and author, and a combined listing Reddit
// refuses gets a band that links each subreddit. Real Reddit. Firefox (CHROMIUM=1: Chromium).
//  1. r/AskHistorians (hot): each sticky's tagline says "submitted … ago by <author>"; each sticky's
//     thread page is asked about once, at its full address (no /comments/<id>/ redirect).
//  2. What was answered is kept for the browser session (storage.session "stickyTimes").
//  3. Back on r/AskHistorians (in-page, then reloaded): the times show again, nothing is asked.
//  4. r/iRacing: the same for another subreddit's stickies.
//  5. Not hot (r/AskHistorians/new/): nothing is asked (a sticky that's among the newest posts shows
//     there in its place, with the time the listing gives it).
//  6. A combined listing whose page fails (this check refuses r/askscience+space's old-reddit page):
//     Reddit's page stays, with a band linking r/askscience and r/space; its r/askscience link
//     opens rebuilt.
//  7. r/technology+hardware as Reddit serves it today: rebuilt, or (refused) the band. Reported.
//   node sticky-times-check.mjs <ext-dir> <out-dir>     Exits non-zero on failure.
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

const profile = fs.mkdtempSync(path.join(os.tmpdir(), "orr-sticky-"));
const ctx = await launch(profile);
// every thread page the add-on asks for (not the page's own navigation), with when it was answered
const asked = [];
await ctx.route((u) => u.hostname === "www.reddit.com" && /\/comments\/[a-z0-9]+(\/|$)/.test(u.pathname) && !/\.json$/.test(u.pathname), (route) => {
  const req = route.request();
  if (req.resourceType() === "document") return route.fallback();
  asked.push({ path: new URL(req.url()).pathname, at: Date.now() });
  return route.fallback();
});
// 6.'s combined listing: its old-reddit page refused, as Reddit does now and then
await ctx.route((u) => u.hostname === "www.reddit.com" && /^\/r\/askscience\+space\/?$/i.test(u.pathname), (route) =>
  route.request().resourceType() === "document" ? route.fallback() : route.fulfill({ status: 403, contentType: "text/html", body: "<html><body>blocked</body></html>" }));

const page = await ctx.newPage();
const rebuilt = () => page.waitForSelector("html.orr-rebuilt #siteTable .thing.link", { timeout: 40000 }).then(() => true).catch(() => false);
for (let i = 0; i < 2; i++) { // (Reddit's first-visit check)
  await page.goto(R + "/r/AskReddit/new/", { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
  if (await rebuilt()) break;
}
if (await page.evaluate(() => /Prove your humanity/i.test(document.body.innerText)).catch(() => false)) {
  console.log("NOT TESTED: Reddit showed its CAPTCHA (never solve it)"); await ctx.close(); process.exit(1);
}
const stickies = () => page.evaluate(() => Array.from(document.querySelectorAll("#siteTable > .thing.stickied.link"), (t) => ({
  name: t.getAttribute("data-fullname"), permalink: t.getAttribute("data-permalink") || "",
  tagline: ((t.querySelector(".tagline") || {}).textContent || "").replace(/\s+/g, " ").trim(),
  author: ((t.querySelector(".tagline a.author") || {}).textContent || ""), time: !!t.querySelector(".tagline time[datetime]") })));
const timed = (s) => s.time && !!s.author && /^submitted .+ ago by /.test(s.tagline);
async function sub(name, label) {
  const n0 = asked.length, t0 = Date.now();
  await page.goto(R + "/r/" + name + "/", { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
  const ok1 = await rebuilt();
  const shownMs = Date.now() - t0;
  await page.waitForTimeout(1500);
  const st = await stickies();
  const mine = asked.slice(n0).filter((a) => st.some((s) => a.path.includes("/comments/" + s.name.slice(3) + "/")));
  console.log(`  ${label}: rebuilt=${ok1} in ${shownMs} ms; ${st.length} stickies; asked ${JSON.stringify(mine.map((a) => a.path))}`);
  st.forEach((s) => console.log("    " + s.name + " | " + s.tagline));
  return { st, mine, all: asked.slice(n0) };
}

// 1.
let x = await sub("AskHistorians", "1. r/AskHistorians");
ok(x.st.length > 0 && x.st.every(timed), `1. every sticky says when and by whom (${x.st.filter(timed).length} of ${x.st.length})`);
ok(x.mine.length === x.st.length && x.st.every((s) => x.mine.filter((a) => a.path === s.permalink).length === 1),
  `1. each sticky's page is asked once, at its full address (${x.mine.length} asked for ${x.st.length})`);
await page.screenshot({ path: path.join(outDir, "sticky-askhistorians.png") }).catch(() => {});
const first = x.st;

// 2.
const kept = (((await store(ctx, "session", "get", ["stickyTimes"])) || {}).stickyTimes) || {};
ok(first.length > 0 && first.every((s) => has(kept, s.name) && kept[s.name].a && kept[s.name].c > 1e9),
  `2. the answers are kept for the session (${first.filter((s) => has(kept, s.name)).length} of ${first.length}: ${JSON.stringify(first.map((s) => kept[s.name]))})`);

// 3. in-page to "new", back to "hot", then a reload
let n0 = asked.length;
await page.evaluate(() => { const a = Array.from(document.querySelectorAll(".tabmenu a")).find((e) => e.textContent.trim() === "new"); if (a) a.click(); });
await page.waitForFunction(() => /\/new\/?$/.test(location.pathname), null, { timeout: 30000 }).catch(() => {});
await page.waitForTimeout(2500);
const onNew = await stickies(); // (a sticky can be among the newest posts: then it's there, in its place, with its time)
ok(/\/new\/?$/.test(new URL(page.url()).pathname) && asked.length === n0 && onNew.every(timed),
  `5. "new" asks nothing about stickies (${asked.length - n0} asked; ${onNew.length} sticky among the newest, timed: ${onNew.every(timed)})`);
await page.evaluate(() => { const a = Array.from(document.querySelectorAll(".tabmenu a")).find((e) => e.textContent.trim() === "hot"); if (a) a.click(); });
await page.waitForFunction(() => /^\/r\/AskHistorians\/?$/i.test(location.pathname) && document.querySelector("#siteTable > .thing.stickied"), null, { timeout: 30000 }).catch(() => {});
await page.waitForTimeout(1500);
let st = await stickies();
ok(st.length === first.length && st.every(timed) && asked.length === n0, `3. back on "hot" in-page: the times show again, nothing asked (${asked.length - n0} asked; ${st.filter(timed).length} of ${st.length})`);
x = await sub("AskHistorians", "3. reloaded");
ok(x.st.length === first.length && x.st.every(timed) && x.mine.length === 0, `3. reloaded: the times show, nothing asked (${x.mine.length} asked)`);

// 4.
x = await sub("iRacing", "4. r/iRacing");
ok(x.st.length > 0 && x.st.every(timed) && x.mine.length === x.st.length && x.mine.every((a) => /^\/r\/iRacing\/comments\/[a-z0-9]+\/[^/]+\/$/i.test(a.path)),
  `4. r/iRacing's stickies too (${x.st.filter(timed).length} of ${x.st.length}; ${x.mine.length} asked)`);

// 6. a combined listing whose page is refused
await page.goto(R + "/r/askscience+space/", { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
await page.waitForSelector("#orr-combined-help", { timeout: 40000 }).catch(() => {});
await page.waitForTimeout(1500);
const band = () => page.evaluate(() => { const b = document.getElementById("orr-combined-help");
  return b ? { text: b.textContent, links: Array.from(b.querySelectorAll("a"), (a) => a.getAttribute("href") + " " + a.textContent), visible: b.getBoundingClientRect().height > 20,
    rebuilt: document.documentElement.classList.contains("orr-rebuilt") } : null; });
let bd = await band();
ok(!!bd && bd.visible && !bd.rebuilt && /blocked this multi-reddit/.test(bd.text) && JSON.stringify(bd.links) === JSON.stringify(["/r/askscience/ r/askscience", "/r/space/ r/space"]),
  `6. Reddit's page stays, with the band linking each subreddit (${JSON.stringify(bd)})`);
await page.screenshot({ path: path.join(outDir, "combined-band.png") }).catch(() => {});
await page.click("#orr-combined-help a[href='/r/askscience/']").catch(() => {});
await page.waitForFunction(() => /^\/r\/askscience\/?$/.test(location.pathname), null, { timeout: 30000 }).catch(() => {});
ok(await rebuilt() && /^\/r\/askscience\/?$/.test(new URL(page.url()).pathname), `6. its r/askscience link opens rebuilt (${page.url()})`);

// 7. r/technology+hardware as Reddit serves it today
await page.goto(R + "/r/technology+hardware/", { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
const got = await Promise.race([
  page.waitForSelector("html.orr-rebuilt #siteTable .thing.link", { timeout: 40000 }).then(() => "rebuilt").catch(() => null),
  page.waitForSelector("#orr-combined-help", { timeout: 40000 }).then(() => "band").catch(() => null)]);
await page.waitForTimeout(1500);
bd = await band();
console.log(`  7. r/technology+hardware today: ${got}${bd ? " " + JSON.stringify(bd.links) : ""}`);
ok(got === "rebuilt" || (got === "band" && bd && bd.links.length === 2), `7. r/technology+hardware: rebuilt, or the band with both links (${got})`);
await page.screenshot({ path: path.join(outDir, "combined-real.png") }).catch(() => {});

await ctx.close();
fs.rmSync(profile, { recursive: true, force: true });
console.log(fails.length ? `\n${fails.length} FAILED` : "\nALL PASS");
process.exit(fails.length ? 1 : 0);
