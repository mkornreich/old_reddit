// Record maps at their cap forget their oldest entries by each entry's own time (v3.17.53), not by
// the map's key order: Chromium's storage hands a map back with its keys sorted, so the first keys
// there are the lowest ids (the oldest posts), not the entries written longest ago (Firefox keeps
// the written order). Logged out, real Reddit; each map is filled to its cap in the session's
// memory, keys written in id order, with the LOWEST ids the most recent (so key order and time
// disagree in both browsers). Firefox (CHROMIUM=1: Chromium).
//  1. subVisits (500): opening r/AskReddit adds it; the oldest visit goes, the lowest id stays.
//  2. threadVisits (800) and visitedPosts (3000): opening a thread adds it to both; the same.
//  3. collapsedComments (400): folding a comment records { t, ids }; a record from before v3.17.53
//     (a bare list of ids, no time) goes first.
//  4. Reloaded, the comment is still folded; a record in the old shape (a bare list) still folds
//     its comment.
//   node record-cap-check.mjs <ext-dir> <out-dir>     Exits non-zero on failure.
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

const profile = fs.mkdtempSync(path.join(os.tmpdir(), "orr-reccap-"));
const ctx = await launch(profile);
const page = await ctx.newPage();
const rebuilt = () => page.waitForSelector("html.orr-rebuilt #siteTable .thing.link", { timeout: 40000 }).then(() => true).catch(() => false);
for (let i = 0; i < 2; i++) { // (Reddit's first-visit check)
  await page.goto(R + "/r/pics/", { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
  if (await rebuilt()) break;
}
if (await page.evaluate(() => /Prove your humanity/i.test(document.body.innerText)).catch(() => false)) {
  console.log("NOT TESTED: Reddit showed its CAPTCHA (never solve it)"); await ctx.close(); process.exit(1);
}
const T = Math.floor(Date.now() / 1000) - 3600; // (all an hour old or more)
const pad = (i, n) => String(i).padStart(n, "0");
const fill = (n, key, val) => Object.fromEntries(Array.from({ length: n }, (_, i) => [key(i), val(i)])); // (i = 0: the lowest id, the newest)
const seed = {
  subVisits: fill(500, (i) => "capsub" + pad(i, 3), (i) => T - i),
  threadVisits: fill(800, (i) => "t3_cap" + pad(i, 3), (i) => ({ t: T - i, c: 10 })),
  visitedPosts: fill(3000, (i) => "t3_vis" + pad(i, 4), (i) => T - i),
  collapsedComments: fill(400, (i) => "t3_col" + pad(i, 3), (i) => (i < 10 ? ["t1_old"] : { t: T - i, ids: ["t1_new"] })),
};
await store(ctx, "session", "set", seed);
// What's stored now, summed up in the add-on itself (the maps are too long to hand back whole:
// Firefox's debugging protocol returns a long string as a handle): each map's size, and the
// entries asked about (map, id), present or not.
async function ext(js) {
  const code = `(async () => JSON.stringify(await (${js})(${CHROMIUM ? "chrome" : "browser"})))()`;
  if (!CHROMIUM) return JSON.parse(await frameEval(BG_RE, code) || "null");
  const p = await ctx.newPage();
  await p.goto(`chrome-extension://${await chromeExtId(ctx)}/options.html`).catch(() => {});
  const r = await p.evaluate(code);
  await p.close();
  return JSON.parse(r || "null");
}
const got = (asks) => ext(`async (b) => {
  const s = await b.storage.session.get(${JSON.stringify(Object.keys(seed))});
  const size = {}, v = {};
  Object.keys(s).forEach((k) => { size[k] = Object.keys(s[k] || {}).length; });
  ${JSON.stringify(asks)}.forEach(([m, id]) => { if (s[m] && Object.prototype.hasOwnProperty.call(s[m], id)) v[m + " " + id] = s[m][id]; });
  return { size, v };
}`);
const has2 = (g, m, id) => Object.prototype.hasOwnProperty.call(g.v, m + " " + id);

// 1. a subreddit visit
await page.goto(R + "/r/AskReddit/", { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
await rebuilt();
await page.waitForTimeout(2500);
let g = await got([["subVisits", "askreddit"], ["subVisits", "capsub499"], ["subVisits", "capsub000"], ["subVisits", "capsub498"]]);
ok(g.size.subVisits === 500 && has2(g, "subVisits", "askreddit") && !has2(g, "subVisits", "capsub499") && has2(g, "subVisits", "capsub000") && has2(g, "subVisits", "capsub498"),
  `1. subVisits: r/AskReddit added, the oldest visit gone, the lowest id kept (${g.size.subVisits}; askreddit ${has2(g, "subVisits", "askreddit")}, capsub499 ${has2(g, "subVisits", "capsub499")}, capsub000 ${has2(g, "subVisits", "capsub000")})`);

// 2. a thread
const href = await page.evaluate(() => { const a = document.querySelector("#siteTable > .thing.link:not(.stickied) a.comments"); return a ? a.getAttribute("href") : ""; });
const t3 = "t3_" + ((/\/comments\/([a-z0-9]+)\//.exec(href) || [])[1] || "none");
await page.click("#siteTable > .thing.link:not(.stickied) a.comments").catch(() => {});
await page.waitForFunction(() => /\/comments\//.test(location.pathname) && document.querySelector(".commentarea .thing.comment"), null, { timeout: 40000 }).catch(() => {});
await page.waitForTimeout(2500);
g = await got([["threadVisits", t3], ["threadVisits", "t3_cap799"], ["threadVisits", "t3_cap000"], ["threadVisits", "t3_cap798"],
  ["visitedPosts", t3], ["visitedPosts", "t3_vis2999"], ["visitedPosts", "t3_vis0000"]]);
ok(g.size.threadVisits === 800 && has2(g, "threadVisits", t3) && !has2(g, "threadVisits", "t3_cap799") && has2(g, "threadVisits", "t3_cap000") && has2(g, "threadVisits", "t3_cap798"),
  `2. threadVisits: the thread added, the one read longest ago gone, the lowest id kept (${g.size.threadVisits}; ${t3} ${has2(g, "threadVisits", t3)}, cap799 ${has2(g, "threadVisits", "t3_cap799")}, cap000 ${has2(g, "threadVisits", "t3_cap000")})`);
ok(g.size.visitedPosts === 3000 && has2(g, "visitedPosts", t3) && !has2(g, "visitedPosts", "t3_vis2999") && has2(g, "visitedPosts", "t3_vis0000"),
  `2. visitedPosts: the same (${g.size.visitedPosts}; ${t3} ${has2(g, "visitedPosts", t3)}, vis2999 ${has2(g, "visitedPosts", "t3_vis2999")}, vis0000 ${has2(g, "visitedPosts", "t3_vis0000")})`);

// 3. fold a comment
const ids = await page.evaluate(() => Array.from(document.querySelectorAll(".commentarea .sitetable > .thing.comment:not(.collapsed):not(.stickied)"), (c) => c.getAttribute("data-fullname")).slice(0, 2));
const c1 = ids[0], c2 = ids[1];
await page.click(`#thing_${c1} > .entry .expand`).catch(() => {});
await page.waitForTimeout(2500);
g = await got([["collapsedComments", t3], ["collapsedComments", "t3_col000"], ["collapsedComments", "t3_col001"], ["collapsedComments", "t3_col399"]]);
const rec = g.v["collapsedComments " + t3];
ok(!!rec && !Array.isArray(rec) && rec.t >= T && JSON.stringify(rec.ids) === JSON.stringify([c1]),
  `3. folding a comment records { t, ids } (${JSON.stringify(rec)})`);
ok(g.size.collapsedComments === 400 && !has2(g, "collapsedComments", "t3_col000") && has2(g, "collapsedComments", "t3_col001") && has2(g, "collapsedComments", "t3_col399"),
  `3. at the cap, a record from before (no time) goes first (${g.size.collapsedComments}; col000 ${has2(g, "collapsedComments", "t3_col000")}, col001 ${has2(g, "collapsedComments", "t3_col001")}, col399 ${has2(g, "collapsedComments", "t3_col399")})`);

// 4. reloaded; then a record in the old shape
const folded = (id) => page.evaluate((id) => { const t = document.getElementById("thing_" + id); return !!t && t.classList.contains("collapsed"); }, id);
const thread = page.url();
await page.goto(thread, { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
await page.waitForSelector(".commentarea .thing.comment", { timeout: 40000 }).catch(() => {});
await page.waitForTimeout(2000);
ok(await folded(c1), `4. reloaded, the comment is still folded (${c1})`);
await ext(`async (b) => { const m = (await b.storage.session.get("collapsedComments")).collapsedComments || {}; m[${JSON.stringify(t3)}] = [${JSON.stringify(c2)}]; await b.storage.session.set({ collapsedComments: m }); return 1; }`);
await page.goto(thread, { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
await page.waitForSelector(".commentarea .thing.comment", { timeout: 40000 }).catch(() => {});
await page.waitForTimeout(2000);
ok(!!c2 && await folded(c2) && !(await folded(c1)), `4. a record in the old shape (a bare list) still folds its comment (${c2}: ${await folded(c2)}; ${c1}: ${await folded(c1)})`);
await page.click(`#thing_${c2} > .entry .expand`).catch(() => {});
await page.waitForTimeout(2500);
g = await got([["collapsedComments", t3]]);
ok(!has2(g, "collapsedComments", t3) && !(await folded(c2)), `4. unfolding it drops the record (${JSON.stringify(g.v["collapsedComments " + t3])})`);

await ctx.close();
fs.rmSync(profile, { recursive: true, force: true });
console.log(fails.length ? `\n${fails.length} FAILED` : "\nALL PASS");
process.exit(fails.length ? 1 : 0);
