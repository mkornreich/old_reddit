// A stickied (pinned) comment shows as stickied (2026-12-16): old reddit's green "stickied comment"
// after its time ("18 hours ago - stickied comment"), and the comment's thing has old reddit's
// "stickied" class. Logged out, real Reddit, Firefox (CHROMIUM=1: Chromium). Default thread:
// r/aviation 1yll70e, whose first comment was pinned by a moderator (not marked as a moderator's).
//   node sticky-comment-check.mjs <ext-dir> <out-dir> [<thread path>]     Exits non-zero on failure.
import "./hidden-display.mjs"; // keep browser windows off the desktop (Wayland)
import { firefox, chromium } from "playwright";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const [extDir, outDir, threadArg] = process.argv.slice(2);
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



const THREAD = threadArg || "/r/aviation/comments/1yll70e/a_closeup_look_at_the_damage_following_the/";
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "orr-sticky-"));
const ctx = await launch(profile);
const page = await ctx.newPage();
for (let i = 0; i < 2; i++) { // (Reddit's first-visit check)
  await page.goto(R + "/r/aviation/", { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
  if (await page.waitForSelector("html.orr-rebuilt #siteTable .thing.link", { timeout: 40000 }).then(() => true).catch(() => false)) break;
}
if (await page.evaluate(() => /Prove your humanity/i.test(document.body.innerText)).catch(() => false)) {
  console.log("NOT TESTED: Reddit showed its CAPTCHA (never solve it)"); await ctx.close(); process.exit(1);
}
await page.goto(R + THREAD, { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
await page.waitForSelector("html.orr-rebuilt .commentarea .thing.comment", { timeout: 40000 }).catch(() => {});
await page.waitForTimeout(2500);
const info = await page.evaluate(() => {
  const top = Array.from(document.querySelectorAll(".commentarea .sitetable > .thing.comment, .commentarea .nestedlisting > .thing.comment"));
  const all = Array.from(document.querySelectorAll(".commentarea .thing.comment"));
  const first = top[0];
  const tl = first && first.querySelector(":scope > .entry > .tagline");
  const lab = tl && tl.querySelector(".stickied-tagline");
  const cs = lab && getComputedStyle(lab);
  return { n: all.length, first: first && first.getAttribute("data-author"), stickied: !!first && first.classList.contains("stickied"),
    label: lab ? lab.textContent : "", title: lab ? lab.title : "", color: cs ? cs.color : "", shown: !!lab && lab.getClientRects().length > 0 && cs.visibility !== "hidden",
    before: lab ? getComputedStyle(lab, "::before").content : "", afterTime: !!(tl && tl.querySelector("time + .stickied-tagline")),
    taglineText: tl ? tl.innerText.replace(/\s+/g, " ") : "", others: all.filter((c) => c !== first && (c.classList.contains("stickied") || c.querySelector(":scope > .entry > .tagline .stickied-tagline"))).length };
});
console.log(JSON.stringify(info));
// (the comment's own lines, from the screen: an element screenshot of a tall element shows the
// "Skip to content" link, which a page never does)
const box = await page.evaluate(() => { const e = document.querySelector(".commentarea .thing.comment > .entry"); if (!e) return null;
  e.scrollIntoView({ block: "center" }); const r = e.getBoundingClientRect(); return { x: Math.max(0, r.left - 40), y: Math.max(0, r.top - 6), width: Math.min(900, r.width + 60), height: Math.min(400, r.height + 12) }; });
if (box) await page.screenshot({ path: path.join(outDir, "sticky-comment.png"), clip: box }).catch(() => {});
ok(info.n > 5 && info.stickied, `the first comment (u/${info.first}) is marked stickied (${info.stickied}; ${info.n} comments)`);
ok(info.label === "stickied comment" && info.afterTime && info.shown && /selected by this subreddit's moderators/.test(info.title),
  `its tagline says "stickied comment" after its time, on screen ("${info.taglineText}")`);
ok(info.color === "rgb(34, 136, 34)" && /- /.test(info.before), `…in old reddit's green (${info.color}), with "- " before it (${info.before})`);
ok(info.others === 0, `no other comment is marked stickied (${info.others})`);
await ctx.close();
fs.rmSync(profile, { recursive: true, force: true });
console.log(fails.length ? `\n${fails.length} FAILED` : "\nALL PASS");
process.exit(fails.length ? 1 : 0);
