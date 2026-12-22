// RES's "show images" (2026-12-22). A link at the end of a listing's tabs opens every picture
// and gallery post's preview at once, and is shown selected (as RES has it); clicked again, it
// closes them. Real Reddit, logged out, Firefox (CHROMIUM=1: Chromium).
//  1. A listing (r/pics): "show images" is the last tab; no picture preview is open.
//  2. Clicked: every picture / gallery post's preview opens (its picture in it), NSFW and spoiler
//     ones unblurred, as opening one with its own button shows it; the link is shown selected.
//  3. Posts infinite scroll adds open too.
//  4. Clicked again: every picture preview closes; the link isn't selected.
//  5. One post's own expand button still opens and closes just that post (and a click on an
//     NSFW one shows it unblurred).
//  6. Pages with no pictures to open have no such link: a thread, a subreddit's wiki, a profile's
//     comments tab, a profile's posts tab without a picture post (u/spez's); the posts tab of
//     someone who posts pictures (one of r/pics' own posters) has it, and it opens them.
//  7. "Show all images" switched on in Options: the open listing turns it on, and a listing
//     loaded afterwards starts with every picture open.
//   node show-images-check.mjs <ext-dir> <out-dir>     Exits non-zero on failure.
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

const profile = fs.mkdtempSync(path.join(os.tmpdir(), "orr-showimg-"));
const ctx = await launch(profile);
const page = ctx.pages()[0] || (await ctx.newPage());
const logs = [];
page.on("console", (m) => { if (/Classic Layout/.test(m.text())) logs.push(m.text()); });
const done = async (code) => { await ctx.close().catch(() => {}); fs.rmSync(profile, { recursive: true, force: true }); process.exit(code); };
const captcha = () => page.evaluate(() => /Prove your humanity/i.test(document.body ? document.body.innerText : "")).catch(() => false);
async function open(url, sel) {
  for (let i = 0; i < 2; i++) {
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
    await page.waitForSelector(sel, { timeout: 60000 }).catch(() => {});
    await page.waitForTimeout(2000);
    if (!(await captcha())) return;
    console.log("  (Reddit showed its CAPTCHA: never solved; loading the page again)");
  }
  console.log("NOT TESTED: Reddit showed its CAPTCHA again (never solve it)");
  await done(1);
}
const TAB = "#header .tabmenu > li#orr-show-images:last-child > a.orr-show-images";
// the listing's picture posts, and how their previews stand
const look = () => page.evaluate(() => {
  const rows = Array.from(document.querySelectorAll("#siteTable .thing.link:not(.orr-filtered):not(.orr-hidden-post)"));
  const pics = rows.filter((t) => t.querySelector(":scope > .entry .expando-button.image"));
  const isOpen = (t) => { const x = t.querySelector(":scope > .entry > .expando"); return !!x && x.style.display !== "none" && !!t.querySelector(":scope > .entry .expando-button.expanded"); };
  const blurred = (t) => { const x = t.querySelector(":scope > .entry > .expando"); return !!x && (x.classList.contains("orr-nsfw") || x.classList.contains("orr-spoiler")) && !x.classList.contains("orr-revealed"); };
  const a = document.querySelector("#orr-show-images a");
  return {
    rows: rows.length, pics: pics.length,
    open: pics.filter(isOpen).length,
    withImg: pics.filter((t) => isOpen(t) && t.querySelector(":scope > .entry > .expando img")).length,
    otherOpen: rows.filter((t) => !t.querySelector(":scope > .entry .expando-button.image") && isOpen(t)).length,
    marked: pics.filter((t) => t.hasAttribute("data-orr-imgexp")).length,
    nsfw: pics.filter((t) => { const x = t.querySelector(":scope > .entry > .expando"); return x && (x.classList.contains("orr-nsfw") || x.classList.contains("orr-spoiler")); }).length,
    nsfwBlurred: pics.filter(blurred).length,
    label: a ? a.textContent + (a.parentNode.classList.contains("selected") ? " (selected)" : "") : null, last: !!document.querySelector("#header .tabmenu > li#orr-show-images:last-child"),
    links: document.querySelectorAll("#orr-show-images").length,
  };
});
const LISTING = "html.orr-rebuilt #siteTable .thing.link";
const errors = [];
page.on("pageerror", (e) => { if (!/redditstatic\.com/.test(String(e.stack || ""))) errors.push(String(e.message).slice(0, 200)); }); // (not Reddit's own scripts': r/pics' wiki throws "t.announce is not a function")

// 1.
await open(R + "/r/pics/", LISTING);
let r = await look();
console.log("  1.", JSON.stringify(r));
if (!r.rows) { console.log("NOT TESTED: the listing wasn't rebuilt " + JSON.stringify(logs.slice(0, 3))); await done(1); }
ok(r.links === 1 && r.last && r.label === "show images" && r.open === 0, `1. "show images" is the listing's last tab (${r.label}); none of its ${r.pics} picture posts open`);

// 2.
await page.click(TAB);
await page.waitForTimeout(3000);
r = await look();
console.log("  2.", JSON.stringify(r));
ok(r.pics > 0 && r.open === r.pics && r.withImg === r.pics && r.otherOpen === 0 && r.label === "show images (selected)" && r.nsfwBlurred === 0,
  `2. clicked: all ${r.open}/${r.pics} picture previews open with their picture, nothing else opened, ${r.nsfw - r.nsfwBlurred}/${r.nsfw} NSFW/spoiler unblurred; it says "${r.label}"`);
await page.screenshot({ path: path.join(outDir, "show-images.png") }).catch(() => {});

// 3.
const before = r.rows;
for (let i = 0; i < 12 && (await look()).rows === before; i++) { await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight)); await page.waitForTimeout(1500); }
await page.waitForTimeout(3000);
r = await look();
console.log("  3.", JSON.stringify(r));
if (r.rows === before) console.log("NOT TESTED 3.: infinite scroll added nothing");
else ok(r.open === r.pics && r.marked === r.pics, `3. infinite scroll added ${r.rows - before} posts: all ${r.pics} picture previews open`);

// 4.
await page.evaluate(() => window.scrollTo(0, 0));
await page.click(TAB);
await page.waitForTimeout(1000);
r = await look();
console.log("  4.", JSON.stringify(r));
ok(r.open === 0 && r.label === "show images", `4. clicked again: no picture preview open (${r.open}); it says "${r.label}"`);

// 5.
const one = await page.evaluate(() => {
  const t = Array.from(document.querySelectorAll("#siteTable .thing.link")).find((x) => x.querySelector(":scope > .entry .expando-button.image") && x.offsetParent);
  return t ? t.id : null;
});
const st = () => page.evaluate((id) => { const t = document.getElementById(id); const x = t.querySelector(":scope > .entry > .expando"); return { open: x.style.display !== "none", cls: t.querySelector(":scope > .entry .expando-button").className, revealed: x.classList.contains("orr-revealed") || !(x.classList.contains("orr-nsfw") || x.classList.contains("orr-spoiler")) }; }, one);
await page.click(`#${one} > .entry .expando-button`);
await page.waitForTimeout(1000);
const s1 = await st(), c1 = (await look()).open;
await page.click(`#${one} > .entry .expando-button`);
await page.waitForTimeout(500);
const s2 = await st(), c2 = (await look()).open;
console.log("  5.", JSON.stringify([s1, c1, s2, c2]));
ok(s1.open && /expanded/.test(s1.cls) && s1.revealed && c1 === 1 && !s2.open && /collapsed/.test(s2.cls) && c2 === 0, `5. one post's own button opens (unblurred) and closes just it`);

// 6.
const posters = await page.evaluate(() => [...new Set(Array.from(document.querySelectorAll("#siteTable .thing.link .tagline a.author"), (a) => a.textContent.trim()))].slice(0, 5));
const thread = await page.evaluate(() => { const a = document.querySelector("#siteTable .thing.link a.comments"); return a ? a.href : null; });
await open(thread, "html.orr-rebuilt .commentarea");
r = await look();
console.log("  6.", JSON.stringify(r));
ok(r.links === 0, `6. a thread's page has no "show images" link`);
for (const [u, sel] of [[R + "/r/pics/wiki/index/", "html.orr-rebuilt #siteTable"], [R + "/user/spez/comments/", "html.orr-rebuilt #siteTable .thing"], [R + "/user/spez/submitted/", "html.orr-rebuilt #siteTable .thing.link"]]) {
  await open(u, sel);
  r = await look();
  console.log("  6.", u, JSON.stringify(r));
  ok(r.links === (r.pics ? 1 : 0), `6. ${u.replace(R, "")}: ${r.pics} picture posts of ${r.rows}, ${r.pics ? "has" : "no"} "show images" link (${r.links})`);
}
let someone = null;
for (const u of posters) { // (a profile can be hidden, or marked mature: the next one)
  await open(`${R}/user/${encodeURIComponent(u)}/submitted/`, "html.orr-rebuilt #siteTable");
  r = await look();
  console.log("  6. a poster's profile:", JSON.stringify(r));
  if (r.pics) { someone = u; break; }
}
if (!someone) console.log("NOT TESTED 6.: none of the posters' profiles shows a picture post");
else {
  const had = r;
  await page.click(TAB);
  await page.waitForTimeout(2000);
  r = await look();
  ok(had.links === 1 && had.last && had.open === 0 && r.open === r.pics && r.label === "show images (selected)", `6. a profile's posts tab with ${had.pics} picture posts has the link, last (${had.label}); clicked, it opens ${r.open}/${r.pics}`);
}

// 7.
await open(R + "/r/pics/", LISTING);
const t1 = await options(ctx, `() => { const el = document.getElementById("expandImages"); const was = el.checked; el.click(); return JSON.stringify([was, el.checked]); }`);
await page.waitForTimeout(2000);
r = await look();
console.log("  7a.", t1, JSON.stringify(r));
ok(t1 === "[false,true]" && r.open === r.pics && r.pics > 0 && r.label === "show images (selected)", `7a. "Show all images" on in Options: the open listing opens all ${r.open}/${r.pics} and says "${r.label}"`);
await open(R + "/r/aww/", LISTING);
await page.waitForTimeout(2000);
r = await look();
console.log("  7b.", JSON.stringify(r));
ok(r.pics === 0 || (r.open === r.pics && r.label === "show images (selected)"), `7b. a listing loaded afterwards (r/aww) starts with all ${r.open}/${r.pics} open, saying "${r.label}"`);

ok(!errors.length, `no page errors ${JSON.stringify(errors.slice(0, 3))}`);
console.log(fails.length ? `\n${fails.length} FAILED` : "\nALL PASS");
await done(fails.length ? 1 : 0);
