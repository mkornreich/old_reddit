// Reddit's added search links (a user's email, 2026-12-20). Reddit turns some phrases in comments
// into links to a Reddit search for them, each inside <search-telemetry-tracker
// view-events="post_detail/view/highlight">. Classic Layout used to drop that wrapper and keep the
// link: the links looked like the author's own, and add-ons that remove them (Reddit AI Link
// Remover, which looks for that wrapper) found nothing. Now the wrapper stays, and with "Remove
// Reddit's added search links" on (the default) the link is plain text. Real Reddit, logged out,
// on a thread that had such links on 2026-12-20 (THREAD=… for another); Firefox (CHROMIUM=1: Chromium).
//  1. Default: the thread's comments keep the wrappers (without Reddit's tracking data), with plain
//     text in them; no added link is left.
//  2. The option switched off on the Options page: the links come back in the open thread, inside
//     the wrappers, where Reddit AI Link Remover's selector finds them.
//  3. The thread loaded again with the option off: the same.
//  4. Switched on again: plain text in the open thread.
//   node search-links-check.mjs <ext-dir> <out-dir>     Exits non-zero on failure.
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
const THREAD = process.env.THREAD || R + "/r/NoStupidQuestions/comments/1ylxqzz/how_did_eileen_gu_go_from_being_the_golden_girl/";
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

const profile = fs.mkdtempSync(path.join(os.tmpdir(), "orr-terms-"));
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
// what the thread's comment texts hold
const look = () => page.evaluate(() => {
  const W = '.commentarea .md search-telemetry-tracker[view-events="post_detail/view/highlight"]';
  const wraps = Array.from(document.querySelectorAll(W));
  return {
    comments: document.querySelectorAll(".commentarea .thing.comment").length,
    wraps: wraps.length,
    inner: document.querySelectorAll(W + ' > search-telemetry-tracker[click-events="search/click/full_search_button"]').length,
    tracking: document.querySelectorAll(".md search-telemetry-tracker[data-faceplate-tracking-context]").length,
    links: Array.from(document.querySelectorAll(W + " a"), (a) => a.getAttribute("href")),
    plain: Array.from(document.querySelectorAll(W + " .orr-search-term"), (s) => s.textContent),
    // an added link (its cId=/iId= tracking ids) anywhere outside a wrapper
    stray: Array.from(document.querySelectorAll(".md a[href*='/search/?q='][href*='cId=']")).filter((a) => !a.closest(W)).length,
    // Reddit AI Link Remover's own selector
    remover: Array.from(document.querySelectorAll('search-telemetry-tracker[view-events="post_detail/view/highlight"]')).filter((t) => t.querySelector("a")).length,
    sample: wraps[0] ? wraps[0].closest(".md").textContent.slice(0, 160) : "",
    defined: typeof customElements !== "undefined" && !!customElements.get("search-telemetry-tracker"),
  };
});
const COMMENT = "html.orr-rebuilt .commentarea .thing.comment";
const toggle = () => options(ctx, `() => { const el = document.getElementById("removeSearchLinks"); const was = el.checked; el.click(); return JSON.stringify([was, el.checked]); }`);

await open(R + "/r/pics/", "html.orr-rebuilt #siteTable .thing.link"); // (Reddit's browser check, if any, happens here)
logs.length = 0;

// 1.
await open(THREAD, COMMENT);
let r = await look();
console.log("  1.", JSON.stringify(r));
if (!r.wraps) {
  console.log(r.comments ? "NOT TESTED: no added search links in this thread's comments now (THREAD=… for another)" : "NOT TESTED: the thread wasn't rebuilt " + JSON.stringify(logs.slice(0, 3)));
  await done(1);
}
await page.screenshot({ path: path.join(outDir, "terms-plain.png") }).catch(() => {});
ok(r.inner === r.wraps && r.tracking === 0 && r.links.length === 0 && r.plain.length === r.wraps && r.plain.every((t) => t.trim()) && r.stray === 0 && r.remover === 0,
  `1. default: ${r.wraps} wrappers kept (no tracking data), plain text in them (${JSON.stringify(r.plain.slice(0, 3))}), no added link left`);
const n = r.wraps, words = r.plain.slice();

// 2.
const t1 = await toggle();
await page.waitForTimeout(1500);
r = await look();
console.log("  2.", t1, JSON.stringify(r));
ok(t1 === "[true,false]" && r.wraps === n && r.links.length === n && r.links.every((h) => /^\/search\/\?q=/.test(h)) && r.plain.length === 0 && r.remover === n,
  `2. switched off on the Options page (${t1}): the ${r.links.length} links are back in the open thread, inside the wrappers (Reddit AI Link Remover's selector finds ${r.remover})`);

// 3.
await open(THREAD, COMMENT);
r = await look();
console.log("  3.", JSON.stringify(r));
ok(r.wraps === n && r.links.length === n && r.plain.length === 0 && r.remover === n && r.tracking === 0,
  `3. loaded again with the option off: ${r.links.length} links inside ${r.wraps} wrappers`);
await page.screenshot({ path: path.join(outDir, "terms-links.png") }).catch(() => {});

// 4.
const t2 = await toggle();
await page.waitForTimeout(1500);
r = await look();
console.log("  4.", t2, JSON.stringify(r));
ok(t2 === "[false,true]" && r.wraps === n && r.links.length === 0 && JSON.stringify(r.plain) === JSON.stringify(words) && r.stray === 0,
  `4. switched on again (${t2}): plain text in the open thread`);

console.log(`NOTE: Reddit's own <search-telemetry-tracker> element is ${r.defined ? "" : "not "}defined on the rebuilt page`);
console.log(fails.length ? `\n${fails.length} FAILED` : "\nALL PASS");
await done(fails.length ? 1 : 0);
