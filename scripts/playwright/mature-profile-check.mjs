// A profile marked mature, logged out (u/Whombrillow, 2026-12-20). Reddit's feed for it is empty,
// and Reddit's page for it opens with a blocking "Mature Content … To view it, please log in to
// confirm your age" dialog. Classic Layout said "there doesn't seem to be anything here"; now it
// says you have to log in to confirm your age, with a link to log in and come back. Real Reddit,
// logged out; Firefox (CHROMIUM=1: Chromium). USER_HIDDEN=… for another such profile.
//  1. The profile, at the address the user reported (after Reddit's browser check: ?solution=…
//     &js_challenge=1…): "u/…'s profile may contain sensitive or adult content. To see it, log in to
//     confirm your age.", the link going to Reddit's login with the profile as dest; nothing else.
//  2. Its comments tab: the same, coming back to the comments tab.
//  3. A profile that shows its posts (u/spez): its posts, no such message.
//   node mature-profile-check.mjs <ext-dir> <out-dir>     Exits non-zero on failure.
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
const USER = process.env.USER_HIDDEN || "Whombrillow";
const REPORTED = R + `/user/${USER}/?solution=${"0".repeat(32)}&js_challenge=1&jsc_token=${"0".repeat(64)}&jsc_orig_r=`; // (the reported address had real values from that browser)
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

const profile = fs.mkdtempSync(path.join(os.tmpdir(), "orr-mature-"));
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
    await page.waitForTimeout(1500);
    if (!(await captcha())) return;
    console.log("  (Reddit showed its CAPTCHA: never solved; loading the page again)");
  }
  console.log("NOT TESTED: Reddit showed its CAPTCHA again (never solve it)");
  await done(1);
}
const look = () => page.evaluate(() => {
  const st = document.querySelector("html.orr-rebuilt .profile-page #siteTable, html.orr-rebuilt #siteTable");
  const msg = document.querySelector("#siteTable .orr-login-to-see");
  const a = msg && msg.querySelector("a");
  return { rebuilt: !!st, text: st ? st.textContent.replace(/\s+/g, " ").trim().slice(0, 200) : "", msg: msg ? msg.textContent.replace(/\s+/g, " ").trim() : "",
    login: a ? a.getAttribute("href") : "", items: document.querySelectorAll("#siteTable .thing[data-fullname]").length, url: location.pathname + location.search };
});
const PROFILE = "html.orr-rebuilt #siteTable";

await open(R + "/r/pics/", "html.orr-rebuilt #siteTable .thing.link"); // (Reddit's browser check, if any, happens here)
logs.length = 0;

// 1.
await open(REPORTED, PROFILE);
let r = await look();
console.log("  1.", JSON.stringify(r), JSON.stringify(logs.slice(0, 2)));
await page.screenshot({ path: path.join(outDir, "mature-profile.png") }).catch(() => {});
const AGE = `u/${USER}'s profile may contain sensitive or adult content. To see it, log in to confirm your age.`;
ok(r.msg === AGE &&
  r.login === "/login/?dest=" + encodeURIComponent(`${R}/user/${USER}/`) && r.items === 0 && !/doesn't seem to be anything/.test(r.text),
  `1. the reported address (${r.url}): "${r.msg}", log in → ${r.login}`);

// 2.
await open(R + `/user/${USER}/comments/`, PROFILE);
r = await look();
console.log("  2.", JSON.stringify(r));
ok(r.msg === AGE &&
  r.login === "/login/?dest=" + encodeURIComponent(`${R}/user/${USER}/comments/`), `2. its comments tab: "${r.msg}"`);

// 3.
await open(R + "/user/spez/", PROFILE + " .thing[data-fullname]");
r = await look();
console.log("  3.", JSON.stringify(Object.assign({}, r, { text: r.text.slice(0, 60) })));
ok(r.items > 0 && !r.msg, `3. a profile that shows its posts (u/spez): ${r.items} items, no log-in message`);

console.log(fails.length ? `\n${fails.length} FAILED` : "\nALL PASS");
await done(fails.length ? 1 : 0);
