// Old reddit's page for a subreddit refused (2026-12-15). A subreddit's look and old sidebar come
// from old reddit's page for it (/r/x+x/). Logged out, Reddit sometimes refuses those (403, for
// hours) while its new pages still come, and a private subreddit's is refused for good. Before
// the fix every subreddit page asked twice, and asked again on the next page. Simulated here by
// answering those requests ourselves (Playwright's routing sees the add-on's own fetches),
// logged out, Firefox (CHROMIUM=1: Chromium):
//  1. all refused: over 5 subreddit pages (r/technology, two more of its pages, r/pics,
//     r/AskReddit; in-page links) the add-on asks at most 3 times; each page still has its sidebar;
//  2. only r/pics refused (a private subreddit, say): r/pics is asked twice, its next page not
//     at all, and r/technology is still asked; its answer gives the sidebar, and its look is kept
//     in the session's memory (not on disk).
//   node old-refused-check.mjs <ext-dir> <out-dir>      Exits non-zero on failure.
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


const BLOCK = "<!doctype html><html><head><title>Blocked</title></head><body>You've been blocked by network security.</body></html>";
const oldPage = (name) => `<!doctype html><html><head><title>${name}</title></head><body><div id="header"><div id="header-bottom-left">` +
  `<span class="pagename"><a href="/r/${name}/">${name}</a></span></div></div><div class="side"><div class="spacer"><div class="titlebox">` +
  `<h1 class="redditname"><a href="/r/${name}/">${name}</a></h1><form><input type="hidden" name="thing_id" value="t5_2qh16"></form>` +
  `<div class="usertext-body"><div class="md"><p>orr-check old sidebar of ${name}</p></div></div></div></div></div>` +
  `<div id="siteTable"></div><div class="nav-buttons"></div></body></html>`;
let mode = "all"; // "all": refuse every subreddit's old page; "pics": refuse r/pics's, answer the others
const asked = [];
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "orr-refused-"));
const ctx = await launch(profile);
await ctx.route(/^https:\/\/www\.reddit\.com\/r\/([A-Za-z0-9_]+)\+([A-Za-z0-9_]+)\/(\?.*)?$/, (route) => {
  const m = /\/r\/([A-Za-z0-9_]+)\+([A-Za-z0-9_]+)\//.exec(route.request().url());
  if (m[1].toLowerCase() !== m[2].toLowerCase()) return route.continue(); // (a real combined listing)
  const sub = m[1].toLowerCase();
  asked.push({ sub, at: page.url().replace(R, "") });
  if (mode === "all" || sub === "pics") return route.fulfill({ status: 403, contentType: "text/html; charset=utf-8", body: BLOCK });
  return route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: oldPage(m[1]) });
});
let page = await ctx.newPage();
const waitListing = async () => { await page.waitForSelector("html.orr-rebuilt #siteTable .thing.link", { timeout: 40000 }).catch(() => {}); await page.waitForTimeout(4000); };
const go = async (u) => { await page.goto(R + u, { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {}); await waitListing(); };
const follow = async (href) => {
  await page.evaluate((href) => { const a = document.createElement("a"); a.id = "orr-check-link"; a.href = href; a.textContent = "x"; document.querySelector("#siteTable").prepend(a); }, href);
  await page.click("#orr-check-link");
  await page.waitForFunction((p) => location.pathname === p, new URL(R + href).pathname, { timeout: 30000 }).catch(() => {});
  await waitListing();
};
const side = () => page.evaluate(() => { const s = document.querySelector(".side .titlebox"); return s ? s.innerText.replace(/\s+/g, " ").slice(0, 80) : ""; });

for (let i = 0; i < 2; i++) { // (Reddit's first-visit check)
  await go("/");
  if (await page.$("html.orr-rebuilt #siteTable .thing.link")) break;
}
if (await page.evaluate(() => /Prove your humanity/i.test(document.body.innerText)).catch(() => false)) {
  console.log("NOT TESTED: Reddit showed its CAPTCHA (never solve it)"); await ctx.close(); process.exit(1);
}

// 1. all refused
const sides = [];
await go("/r/technology/"); sides.push(["r/technology", await side()]);
await follow("/r/technology/new/"); sides.push(["r/technology/new", await side()]);
await follow("/r/technology/top/?t=week"); sides.push(["r/technology/top", await side()]);
await follow("/r/pics/"); sides.push(["r/pics", await side()]);
await follow("/r/AskReddit/"); sides.push(["r/AskReddit", await side()]);
console.log("asked:", JSON.stringify(asked));
ok(asked.length >= 1 && asked.length <= 3, `1. all refused: over 5 subreddit pages the add-on asked ${asked.length} times (at most 3)`);
ok(sides.every(([, s]) => s.length > 0), `1. each page still has its sidebar (${sides.map(([p, s]) => p + (s ? " ✓" : " ✗")).join(", ")})`);

// 2. only r/pics refused (a fresh page load: the add-on starts over)
mode = "pics";
asked.length = 0;
await go("/r/pics/");
const picsAsked = asked.length;
await follow("/r/pics/new/");
const picsAgain = asked.length - picsAsked;
await follow("/r/technology/");
const techAsked = asked.filter((a) => a.sub === "technology").length;
await page.waitForTimeout(1500);
const techSide = await side();
console.log("asked:", JSON.stringify(asked));
ok(picsAsked === 2 && picsAgain === 0, `2. a refused subreddit: asked twice on its page (${picsAsked}), not again on its next page (${picsAgain})`);
ok(techAsked === 1 && /orr-check old sidebar of technology/.test(techSide), `2. another subreddit is still asked (${techAsked}) and its answer gives the sidebar ("${techSide}")`);
const sess = await store(ctx, "session", "get", ["orrSubTheme:technology"]);
const loc = await store(ctx, "local", "get", ["orrSubTheme:technology"]);
ok(has(sess, "orrSubTheme:technology") && !has(loc, "orrSubTheme:technology"), `2. its look is kept in the session's memory (${has(sess, "orrSubTheme:technology")}), not on disk (${has(loc, "orrSubTheme:technology")})`);

await ctx.close();
fs.rmSync(profile, { recursive: true, force: true });
console.log(fails.length ? `\n${fails.length} FAILED` : "\nALL PASS");
process.exit(fails.length ? 1 : 0);
