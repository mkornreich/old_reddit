// Subreddit and thread visits (PR #38, dirkaw, 2026-12-14). Logged out (fresh profile),
// Firefox (temporary add-on) or Chromium (CHROMIUM=1):
//  Default sort on arrival:
//   - with "technology: sort=new" (Options → Per-subreddit preferences), following a link to
//     r/technology/ from the front page in-page lands on /new/ (it used to only on a full load);
//   - its "hot" tab then stays hot (no bounce back to the default); Back gives /new/ again,
//     and Forward hot.
//   - a combined listing's rule written the other way round ("technology+hardware: sort=top,
//     t=week"; Reddit sends that listing to r/hardware+technology) applies there, on a fresh
//     load and on a link followed in-page, and the name's card says it's the default.
//  Since last visit:
//   - r/technology top's time menu has "since last visit (… ago)"; it lists posts (t=lastvisit),
//     shown as the chosen time; r/popular's has none;
//   - logged out, the visit times are in the browser session's memory, not on disk.
//  Threads:
//   - a thread read before (its record set back to just after it was posted) flags its
//     comments new; following a link out of its comments and coming Back keeps them flagged
//     (it used to mark the whole thread read); opening it afresh later starts a new visit, with
//     nothing new.
//   node visits-check.mjs <ext-dir> <out-dir>      Exits non-zero on failure.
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

const profile = fs.mkdtempSync(path.join(os.tmpdir(), "orr-visits-"));
const ctx = await launch(profile);
const page = await ctx.newPage();
page.on("console", (m) => { if (/Classic Layout/.test(m.text())) console.log("console:", m.text().slice(0, 200)); });
const here = () => { const u = new URL(page.url()); return u.pathname + u.search; };
async function waitListing() {
  await page.waitForSelector("html.orr-rebuilt #siteTable .thing.link", { timeout: 40000 }).catch(() => {});
  await page.waitForTimeout(2000);
}
// follow a link in-page, the way a click on one in the page does
async function follow(href, where = "#siteTable") {
  await page.evaluate(({ href, where }) => {
    window.__orrSameDoc = 1;
    const a = document.createElement("a");
    a.id = "orr-check-link"; a.href = href; a.textContent = "the link";
    const box = document.querySelector(where) || document.body;
    box.prepend(a);
  }, { href, where });
  await page.click("#orr-check-link");
  await page.waitForTimeout(2500);
}
const sameDoc = () => page.evaluate(() => window.__orrSameDoc === 1);

await page.goto(R + "/", { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {}); // (Reddit's first-visit check)
await waitListing();

// ---- default sort on arrival ----
await options(ctx, `() => { const t = document.getElementById("sub-prefs"); t.value = "technology: sort=new\\ntechnology+hardware: sort=top, t=week"; t.dispatchEvent(new Event("change", { bubbles: true })); return "ok"; }`);
await page.bringToFront();
await page.goto(R + "/", { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
await waitListing();
await follow("/r/technology/");
await waitListing();
let at = here();
ok(await sameDoc() && /^\/r\/technology\/new\/?$/.test(at), `following a link to r/technology/ from the front page (in-page) lands on its default, /new/ (${at})`);
await page.click(".tabmenu a[href$='/r/technology/'], .tabmenu a[href$='/r/technology']").catch(async () => {
  await page.evaluate(() => { const a = Array.from(document.querySelectorAll(".tabmenu a")).find((x) => x.textContent.trim() === "hot"); if (a) a.click(); });
});
await waitListing();
await page.waitForTimeout(1500);
at = here();
ok(/^\/r\/technology\/?$/.test(at), `its "hot" tab stays hot (${at})`);
await page.goBack();
await waitListing();
const back = here();
await page.goForward();
await waitListing();
const fwd = here();
ok(/^\/r\/technology\/new\/?$/.test(back) && /^\/r\/technology\/?$/.test(fwd), `Back gives /new/ again, Forward hot (${back}, ${fwd})`);

// ---- a combined listing's rule, written in the other order from the one Reddit uses ----
// (Reddit sends r/technology+hardware to r/hardware+technology; Options' own example is
// "technology+hardware: sort=new")
await page.goto(R + "/r/technology+hardware/", { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
await waitListing();
at = here();
// (Reddit sends it on to r/hardware+technology/ — most of the time: either way the rule applies)
ok(/^\/r\/(technology\+hardware|hardware\+technology)\/top\/?\?t=week$/.test(at), `"technology+hardware: sort=top, t=week" applies when it's opened (${at})`);
const rebuiltMulti = await page.evaluate(() => document.documentElement.classList.contains("orr-rebuilt") && !!document.querySelector("#header .pagename a"));
if (!rebuiltMulti) console.log("  NOT TESTED: its card (Reddit refused the combined listing just then: its own page shows)");
else {
await page.mouse.move(5, 600);
await page.hover("#header .pagename a").catch(() => {});
await page.waitForFunction(() => { const c = document.getElementById("orr-hovercard"); return c && c.style.display === "block" && c.textContent.trim(); }, null, { timeout: 15000 }).catch(() => {});
const card = await page.evaluate(() => { const c = document.getElementById("orr-hovercard"); return c && c.style.display === "block" ? c.textContent.replace(/\s+/g, " ").trim() : ""; });
ok(/default sort: top \(past week\) ✓/.test(card), `…and its name's card says it's the default ("${card}")`);
}
await page.goto(R + "/", { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
await waitListing();
await follow("/r/technology+hardware/");
await waitListing();
at = here();
ok(/^\/r\/(technology\+hardware|hardware\+technology)\/top\/?\?t=week$/.test(at), `…and on a link to r/technology+hardware/ followed in-page (${at})`);

// ---- since last visit ----
await page.goto(R + "/r/technology/top/", { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
await waitListing();
const menu = await page.evaluate(() => { const a = Array.from(document.querySelectorAll(".content a")).find((x) => /since last visit/.test(x.textContent)); return a ? { text: a.textContent, href: a.getAttribute("href") } : null; });
ok(!!menu && /since last visit \(.+ ago\)/.test(menu.text) && /\?t=lastvisit$/.test(menu.href), `r/technology top's time menu: ${JSON.stringify(menu)}`);
if (menu) {
  await page.click(`.content a[href="${menu.href}"]`);
  await waitListing();
  const L = await page.evaluate(() => { const a = Array.from(document.querySelectorAll(".content a")).find((x) => /since last visit/.test(x.textContent)); return { n: document.querySelectorAll("#siteTable > .thing.link").length, bold: !!a && /bold/.test(a.getAttribute("style") || ""), err: !!document.getElementById("noresults") }; });
  ok(/t=lastvisit/.test(here()) && L.bold && (L.n > 0 || L.err), `"since last visit" lists the posts since (${here()}: ${L.n} posts${L.err ? ", none in that time" : ""}), shown as chosen`);
  await page.screenshot({ path: path.join(outDir, "lastvisit.png") }).catch(() => {});
}
await page.goto(R + "/r/popular/top/", { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
await waitListing();
const pop = await page.evaluate(() => ({ menu: !!document.querySelector(".content a[href*='t=week']"), last: Array.from(document.querySelectorAll(".content a")).some((x) => /since last visit/.test(x.textContent)) }));
ok(pop.menu && !pop.last, `r/popular top: no "since last visit" (${JSON.stringify(pop)})`);
const loc = await store(ctx, "local", "get", ["subVisits", "keptSubVisits"]);
const ses = await store(ctx, "session", "get", ["subVisits"]);
ok(!has(loc, "subVisits") && !has(loc, "keptSubVisits") && has(ses && ses.subVisits, "technology"), `logged out, the visit times are in the session's memory (${Object.keys((ses && ses.subVisits) || {}).join(",") || "none"}), not on disk (${Object.keys(loc || {}).join(",") || "none"})`);

// ---- a thread: Back from a link in its comments keeps its new comments ----
await page.goto(R + "/r/technology/", { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
await waitListing();
const th = await page.evaluate(() => {
  const t = Array.from(document.querySelectorAll("#siteTable > .thing.link")).filter((x) => !x.classList.contains("stickied") && +x.getAttribute("data-comments") >= 15)[0];
  return t ? { t3: t.getAttribute("data-fullname"), created: +t.getAttribute("data-created"), href: t.getAttribute("data-permalink") } : null;
});
if (!th) ok(false, "a thread on r/technology with 15+ comments — not tested");
else {
  const id = th.t3.replace(/^t3_/, "");
  await store(ctx, "session", "set", { threadVisits: { [id]: { t: Math.floor(th.created) + 60, c: 1 }, [th.t3]: { t: Math.floor(th.created) + 60, c: 1 } } });
  await page.goto(R + th.href, { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
  await page.waitForSelector("html.orr-rebuilt .commentarea .thing.comment", { timeout: 40000 }).catch(() => {});
  await page.waitForTimeout(2500);
  const newCount = () => page.evaluate(() => document.querySelectorAll(".commentarea .thing.comment.orr-new").length);
  const n0 = await newCount();
  ok(n0 > 0, `a thread read just after it was posted flags its comments new (${n0})`);
  await follow("/r/technology/", ".commentarea");
  const away = here();
  await page.goBack();
  await page.waitForSelector("html.orr-rebuilt .commentarea .thing.comment", { timeout: 40000 }).catch(() => {});
  await page.waitForTimeout(2500);
  const n1 = await newCount();
  ok(n0 > 0 && /^\/r\/technology\/?/.test(away) && n1 >= Math.min(n0, 1) && n1 >= n0 * 0.8, `following a link out of its comments and coming Back keeps them flagged new (${n0} → ${n1})`);
  await page.goto("about:blank");
  await page.goto(R + th.href, { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
  await page.waitForSelector("html.orr-rebuilt .commentarea .thing.comment", { timeout: 40000 }).catch(() => {});
  await page.waitForTimeout(2500);
  const n2 = await newCount();
  ok(n2 < n0, `opening it afresh starts a new visit: nothing (or only the very newest) new (${n2})`);
}

await ctx.close();
fs.rmSync(profile, { recursive: true, force: true });
console.log(fails.length ? `\n${fails.length} FAILED` : "\nALL PASS");
process.exit(fails.length ? 1 : 0);
