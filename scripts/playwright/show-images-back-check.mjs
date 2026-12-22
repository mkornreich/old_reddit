// "show images" (PR #48, tomhense) beyond show-images-check.mjs: coming Back, the keyboard, filters,
// spoilers and narrow screens. As merged, the link's state was lost on Back: with every picture
// open you went down r/pics, opened a post's comments, came Back, and the pictures were closed
// and the post was ~1800px away. Now Back finds the page as you left it. Real Reddit, logged out,
// Firefox (CHROMIUM=1: Chromium). PART=back or PART=rest runs half of it (each ~1 minute).
//  back:
//  1. r/pics, "show images" clicked, down to the 15th post, its comments, Back: the pictures are
//     open, the link selected, the post where it was on screen.
//  2. Switched off there, the comments again, Back: still off, the post where it was.
//  3. r/pics opened afresh by a link: it starts as the option says (off).
//  4. "Show all images" on in Options, "show images" switched off on the page, comments, Back: off.
//  rest:
//  5. Keyboard: the link takes focus; Enter switches it on, Space off (without scrolling the page).
//  6. A picture closed by hand while it's on stays closed when infinite scroll adds posts.
//  7. A post hidden by a filter isn't opened; "show" on the filter bar opens it.
//  8. Spoilers (every other post marked one here, on the first page and on what infinite scroll
//     adds): shown unblurred, as the option always did.
//  9. A narrow window (412px): the page gets no wider than it is without the link (old reddit's
//     layout is wider than that window anyway: it scrolls sideways).
// 10. Pages with no picture to open have no link: logged-out search (its results don't say which
//     are pictures), a text-only listing (r/AskReddit).
//   node show-images-back-check.mjs <ext-dir> <out-dir>     Exits non-zero on failure.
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


const LISTING = "html.orr-rebuilt #siteTable .thing.link";
const TAB = "#orr-show-images a";
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "orr-showback-"));
const ctx = await launch(profile);
const page = ctx.pages()[0] || (await ctx.newPage());
const errors = [];
page.on("pageerror", (e) => { if (!/redditstatic\.com/.test(String(e.stack || ""))) errors.push(String(e.message).slice(0, 200)); }); // (not Reddit's own scripts': r/pics' wiki throws "t.announce is not a function")
const done = async (code) => { await ctx.close().catch(() => {}); fs.rmSync(profile, { recursive: true, force: true }); process.exit(code); };
const captcha = () => page.evaluate(() => /Prove your humanity/i.test(document.body ? document.body.innerText : "")).catch(() => false);
async function open(url, sel) {
  for (let i = 0; i < 3; i++) {
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
    await page.waitForSelector(sel, { timeout: 40000 }).catch(() => {});
    await page.waitForTimeout(2000);
    if (!(await captcha()) && (await page.$(sel))) return;
    console.log("  (not shown, or Reddit's CAPTCHA, which is never solved: loading the page again)");
  }
  console.log("NOT TESTED: " + url + " never showed"); await done(1);
}
const look = () => page.evaluate(() => {
  const vis = Array.from(document.querySelectorAll("#siteTable .thing.link")).filter((t) => t.offsetParent);
  const pics = vis.filter((t) => t.querySelector(":scope > .entry .expando-button.image"));
  const isOpen = (t) => !!t.querySelector(":scope > .entry .expando-button.expanded");
  const x = (t) => t.querySelector(":scope > .entry > .expando");
  const gated = pics.filter((t) => x(t) && /orr-(nsfw|spoiler)\b/.test(x(t).className));
  const a = document.querySelector("#orr-show-images a");
  return { rows: vis.length, pics: pics.length, open: pics.filter(isOpen).length, gated: gated.length, gatedBlurred: gated.filter((t) => isOpen(t) && !x(t).classList.contains("orr-revealed")).length,
    on: a ? a.parentNode.classList.contains("selected") : null, y: Math.round(scrollY), h: document.body.scrollHeight };
});
const where = (id) => page.evaluate((id) => { const t = document.getElementById(id); return t ? Math.round(t.getBoundingClientRect().top) : null; }, id);
const setOpt = (v) => store(ctx, "sync", "set", { expandImages: v });
// from a listing with its pictures open: go down to a post, open its comments, come Back
async function backTest(n, label) {
  for (let i = 0; i < 10 && (await look()).rows < n + 6; i++) { await page.evaluate(() => scrollTo(0, document.body.scrollHeight)); await page.waitForTimeout(1500); }
  await page.waitForTimeout(2000);
  const id = await page.evaluate((n) => { const t = Array.from(document.querySelectorAll("#siteTable .thing.link")).filter((x) => x.offsetParent && x.querySelector("a.comments"))[n]; t.scrollIntoView({ block: "start" }); scrollBy(0, -200); return t.id; }, n);
  await page.waitForTimeout(2500);
  const before = Object.assign(await look(), { top: await where(id) });
  await page.evaluate((id) => document.getElementById(id).querySelector("a.comments").click(), id);
  await page.waitForSelector(".commentarea", { timeout: 40000 }).catch(() => {});
  await page.waitForTimeout(2000);
  await page.goBack({ waitUntil: "commit" }).catch(() => {});
  await page.waitForFunction((id) => !document.querySelector(".commentarea") && !!document.getElementById(id), id, { timeout: 40000 }).catch(() => {});
  await page.waitForTimeout(5000);
  const after = Object.assign(await look(), { top: await where(id) });
  console.log("  " + label, id, "\n    before", JSON.stringify(before), "\n    after ", JSON.stringify(after));
  return { before, after };
}

const PART = process.env.PART || "";
const more = async () => { const n = (await look()).rows; for (let i = 0; i < 10 && (await look()).rows <= n; i++) { await page.evaluate(() => scrollTo(0, document.body.scrollHeight)); await page.waitForTimeout(1200); } await page.waitForTimeout(1500); return (await look()).rows - n; };
const near = (r) => r.before.top !== null && r.after.top !== null && Math.abs(r.before.top - r.after.top) <= 40;

if (PART !== "rest") {
  await open(R + "/r/pics/", LISTING);
  // 1.
  await page.click(TAB);
  let r = await backTest(14, "1. on, Back");
  ok(r.before.on && r.before.open === r.before.pics && r.after.on === true && r.after.pics > 0 && r.after.open === r.after.pics && near(r),
    `1. Back with "show images" on: ${r.after.open}/${r.after.pics} pictures open, the post at ${r.after.top}px (was ${r.before.top}px)`);
  // 2.
  await page.evaluate((t) => document.querySelector(t).click(), TAB);
  await page.waitForTimeout(500);
  r = await backTest(14, "2. off again, Back");
  ok(r.before.on === false && r.before.open === 0 && r.after.on === false && r.after.open === 0 && near(r), `2. switched off, Back: ${r.after.open} open, the post at ${r.after.top}px (was ${r.before.top}px)`);
  // 3.
  await page.evaluate((t) => document.querySelector(t).click(), TAB);
  await page.evaluate(() => { const a = document.createElement("a"); a.href = "/r/pics/"; document.querySelector("#siteTable").appendChild(a); document.querySelector("#siteTable").removeAttribute("id"); a.click(); });
  await page.waitForSelector("#siteTable .thing.link", { timeout: 40000 }).catch(() => {});
  await page.waitForTimeout(2000);
  let s = await look();
  console.log("  3.", JSON.stringify(s));
  ok(s.pics > 0 && s.on === false && s.open === 0, `3. a fresh visit to the page starts as the option says: off (${s.open}/${s.pics} open)`);
  // 4.
  await setOpt(true); await page.waitForTimeout(1500);
  s = await look();
  await page.evaluate((t) => document.querySelector(t).click(), TAB);
  r = await backTest(14, "4. option on, link off, Back");
  ok(s.on === true && s.open === s.pics && r.after.on === false && r.after.open === 0 && near(r), `4. the option on (${s.open}/${s.pics} opened), the link off, Back: ${r.after.open} open, the post at ${r.after.top}px (was ${r.before.top}px)`);
  await setOpt(false);
}

if (PART !== "back") {
  await ctx.route((u) => u.hostname === "www.reddit.com" && /\/svc\/shreddit\/.*more-posts/.test(u.pathname) && /aww/i.test(u.pathname + u.search), async (route) => {
    const res = await route.fetch(); let t = await res.text(), i = 0;
    t = t.replace(/<shreddit-post\b/g, (m) => (i++ % 2 ? m : m + " spoiler")); await route.fulfill({ response: res, body: t }); });
  await open(R + "/r/aww/", LISTING);
  // 5.
  await page.focus(TAB);
  await page.keyboard.press("Enter"); await page.waitForTimeout(1500);
  const k1 = await look();
  await page.focus(TAB);
  await page.keyboard.press("Space"); await page.waitForTimeout(800);
  const k2 = await look();
  console.log("  5.", JSON.stringify([k1, k2]));
  ok(k1.on === true && k1.pics > 0 && k1.open === k1.pics && k2.on === false && k2.open === 0 && k2.y === 0, `5. keyboard: Enter opens ${k1.open}/${k1.pics}, Space closes them (page at ${k2.y}px)`);
  // 6. + 8.
  await page.click(TAB); await page.waitForTimeout(1500);
  const shut = await page.evaluate(() => { const t = Array.from(document.querySelectorAll("#siteTable .thing.link")).filter((x) => x.offsetParent && x.querySelector(".expando-button.image.expanded"))[1]; t.querySelector(".expando-button").click(); return t.id; });
  const g1 = await look();
  const added = await more();
  const g2 = await look();
  const still = await page.evaluate((id) => document.getElementById(id).querySelector(".expando-button").classList.contains("collapsed"), shut);
  console.log("  6/8.", JSON.stringify([g1, added, g2, still]));
  if (!added) console.log("NOT TESTED 6.: infinite scroll added nothing");
  else ok(still && g2.open === g2.pics - 1, `6. one closed by hand stays closed after ${added} more posts (${g2.open}/${g2.pics} open)`);
  ok(g1.gated > 0 && g1.gatedBlurred === 0 && g2.gatedBlurred === 0 && (!added || g2.gated > g1.gated), `8. spoilers unblurred: ${g1.gated} on the first page, ${g2.gated} with what infinite scroll added`);
  // 7.
  const victim = await page.evaluate(() => { const t = Array.from(document.querySelectorAll("#siteTable .thing.link")).filter((x) => x.offsetParent && x.querySelector(".expando-button.image"))[2]; return { id: t.id, author: t.getAttribute("data-author") }; });
  await store(ctx, "sync", "set", { filters: { subreddits: [], users: [victim.author], domains: [], keywords: [], flairs: [], highlights: [] } });
  await open(R + "/r/aww/", LISTING);
  await page.click(TAB); await page.waitForTimeout(1500);
  const st = () => page.evaluate((id) => { const t = document.getElementById(id); return t ? { hidden: t.classList.contains("orr-filtered") && !t.offsetParent, open: !!t.querySelector(".expando-button.expanded") } : null; }, victim.id);
  const f1 = await st();
  await page.evaluate(() => { const a = document.querySelector(".orr-filtered-toggle"); if (a) a.click(); }); await page.waitForTimeout(800);
  const f2 = await st();
  console.log("  7.", JSON.stringify([victim, f1, f2]));
  if (!f1) console.log("NOT TESTED 7.: the post left the listing");
  else ok(f1.hidden && !f1.open && !f2.hidden && f2.open, `7. a filtered post isn't opened while hidden, and is once shown`);
  // 9.
  await page.setViewportSize({ width: 412, height: 800 }); await page.waitForTimeout(1000);
  await page.evaluate(() => scrollTo(0, 0));
  const w = await page.evaluate((t) => { const b = document.querySelector(t).getBoundingClientRect(); const wide = document.documentElement.scrollWidth; const li = document.querySelector("#orr-show-images"); li.style.display = "none"; const without = document.documentElement.scrollWidth; li.style.display = ""; return { left: Math.round(b.left), right: Math.round(b.right), top: Math.round(b.top), wide, without }; }, TAB);
  await page.screenshot({ path: path.join(outDir, "narrow.png") }).catch(() => {});
  console.log("  9.", JSON.stringify(w));
  ok(w.left >= 0 && w.right <= Math.max(412, w.without) && w.wide <= w.without, `9. a 412px window: the link at ${w.left}–${w.right}px, the page no wider (${w.wide} vs ${w.without})`);
  // 10.
  await page.setViewportSize({ width: 1400, height: 900 });
  for (const u of ["/search/?q=cat+picture", "/r/AskReddit/"]) {
    await open(R + u, LISTING);
    const s = await look();
    console.log("  10.", u, JSON.stringify(s));
    ok(s.rows > 0 && (s.pics > 0) === (s.on !== null), `10. ${u}: ${s.pics} picture posts, ${s.on === null ? "no" : "a"} "show images" link`);
  }
}
ok(!errors.length, `no page errors ${JSON.stringify(errors.slice(0, 3))}`);
console.log(fails.length ? `\n${fails.length} FAILED` : "\nALL PASS");
await done(fails.length ? 1 : 0);
