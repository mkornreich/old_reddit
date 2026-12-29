// PR #50 (dirkaw): "n" (the next new comment) at the end of the page, and while Reddit's limit is low. The add-on itself,
// logged out, on a made-up thread read before: the page's requests to Reddit are answered here, so nothing is asked of
// Reddit. "Infinite scroll for comments" is off, so only "n" loads more.
//  1. PART=end: the last five comments are new, too near the page's end to reach the top of the window. Each press goes
//     on to the next one, then back to the very first (v3.17.62 went back and forth between the last ones).
//     Scrolled up again by hand, "n" goes to the first new comment below the top.
//  2. PART=more: the same page, with more comments to load: after the last one "n" loads them and goes to the new one there.
//  3. PART=low: Reddit says its allowance is nearly used up: "n" pauses instead of loading, counts down every second,
//     asks nothing when pressed again, Esc closes it; once it's renewed it says so, and "n" goes on.
//   node new-end-check.mjs <ext-dir> <out-dir>     (CHROMIUM=1: Chromium; PART=end|more|low)  Exits non-zero on failure.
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

const PART = process.env.PART || "all", now = Date.now(), sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const THREAD = "/r/test/comments/end1/a_thread/", TOP = 20, isNew = (i) => i === 3 || (i >= 16 && i < TOP) || i === 24;
let more = false, left = 250, reset = 300, resetAt = 0, loads = 0;
const comment = (i) => `<shreddit-comment thingid="t1_e${i}" depth="0" author="someone" score="3" created="${new Date(isNew(i) ? now - 60e3 : now - 7200e3).toISOString()}" permalink="${THREAD}e${i}/"><div slot="comment"><p>Comment ${i}.${i < 16 ? " Some words to read.".repeat(60) : ""}</p></div></shreddit-comment>`;
const range = (a, b) => Array.from({ length: b - a }, (_, k) => comment(a + k)).join("");
const stub = (at) => `<faceplate-partial class="top-level" id="top-level-more-comments-partial" loading="lazy" src="/svc/shreddit/more-comments/test/t3_end1?top-level=1&amp;comments-remaining=${30 - at}&amp;commentPositionOffset=${at}" method="post"><input type="hidden" name="cursor" value="t-${at}"></faceplate-partial>`;
const thread = () => `<!doctype html><html><head><title>t</title></head><body><shreddit-app><shreddit-post id="t3_end1" post-type="text" post-title="A thread" author="someone" permalink="${THREAD}" subreddit-name="test" subreddit-prefixed-name="r/test" domain="self.test" score="5" comment-count="30" created-timestamp="${new Date(now - 9000e3).toISOString()}"></shreddit-post><shreddit-comment-tree-stats total-comments="30" sort="CONFIDENCE"></shreddit-comment-tree-stats><shreddit-comment-tree>${range(0, TOP)}${more ? stub(TOP) : ""}</shreddit-comment-tree></shreddit-app></body></html>`;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "orr-nend-"));
const ctx = await launch(profile);
await ctx.route((u) => /(^|\.)(reddit\.com|redd\.it|redditstatic\.com|redditmedia\.com)$/.test(u.hostname), async (route) => {
  const q = route.request(), p = new URL(q.url()).pathname; if (resetAt && Date.now() >= resetAt) { left = 250; resetAt = 0; }
  const html = (body, status = 200) => route.fulfill({ status, contentType: "text/html; charset=UTF-8", headers: { "x-ratelimit-remaining": String(left), "x-ratelimit-used": "2", "x-ratelimit-reset": String(resetAt ? Math.ceil((resetAt - Date.now()) / 1000) : 300) }, body }).catch(() => {});
  if (q.resourceType() === "document") return html("<!doctype html><html><head><title>test</title></head><body><shreddit-app></shreddit-app></body></html>");
  if (/\.json$|^\/api\//.test(p)) return route.fulfill({ status: 403, contentType: "text/html", body: "blocked" }).catch(() => {});
  if (p === THREAD) return html(thread());
  if (/\/more-comments\//.test(p)) { loads++; const at = +(new URLSearchParams(q.postData() || "").get("cursor") || "t-20").slice(2); return html(range(at, at + 5) + (at + 5 < 30 ? stub(at + 5) : "")); }
  return html("", 404);
});
const page = ctx.pages()[0] || (await ctx.newPage()); await page.setViewportSize({ width: 1400, height: 900 }); await page.emulateMedia({ reducedMotion: "reduce" });
const errors = []; page.on("pageerror", (e) => errors.push(String(e.message).slice(0, 160)));
await store(ctx, "sync", "set", { infiniteComments: false }); await store(ctx, "local", "set", { infiniteComments: false });
const open = async () => { loads = 0; await page.goto("about:blank"); await store(ctx, "session", "set", { threadVisits: { t3_end1: { t: Math.floor(now / 1000) - 1800, c: 15, p: "test/a_thread" } } });
  await page.goto(R + THREAD, { waitUntil: "domcontentloaded" }).catch(() => {}); await page.waitForSelector("html.orr-rebuilt .commentarea.orr-visited-before .thing.comment.orr-new", { timeout: 25000 }).catch(() => {}); await page.waitForTimeout(900); };
const toast = () => page.evaluate(() => (document.getElementById("orr-toast") || {}).textContent || "");
// presses n; where it went (the comment that flashes), or null
const n = async (wait = 350) => { await page.evaluate(() => document.querySelectorAll(".orr-flash").forEach((x) => x.classList.remove("orr-flash"))); await page.keyboard.press("n"); await sleep(wait);
  return page.evaluate(() => { const t = document.querySelector(".thing.comment.orr-flash"); return t ? +t.getAttribute("data-fullname").slice(4) : null; }); };
const presses = async (k, wait) => { const o = []; for (let x = 0; x < k; x++) o.push(await n(wait)); return o; };

if (PART === "end" || PART === "all") {
  await open(); const g = await page.evaluate(() => document.querySelector('[data-fullname="t1_e16"]').getBoundingClientRect().top + scrollY > document.documentElement.scrollHeight - innerHeight);
  const got = await presses(12);
  ok(g && got.join() === "3,16,17,18,19,3,16,17,18,19,3,16", `1. new: 3 and 16–19, those at the page's end (${g}); 12 presses went to ${got.join(", ")}`);
  await presses(3); await page.evaluate(() => scrollTo(0, 0)); await sleep(200); const up = await presses(2);
  ok(up.join() === "3,16", `1. scrolled to the top by hand: then ${up.join(", ")}`);
}
if (PART === "more" || PART === "all") {
  more = true; await open(); const got = await presses(5); const l0 = loads, a = await n(4500), t = await toast(), b = a === 24 ? a : await n(4500);
  ok(got.join() === "3,16,17,18,19" && l0 === 0 && b === 24 && loads >= 1, `2. ${got.join(", ")}, then loading more (${loads} loads) it went to ${b} (${JSON.stringify(t)})`);
  const rest = await presses(3, 5000); ok(rest.includes(3) && !rest.includes(18), `2. the rest loaded, nothing new there: ${rest.join(", ")}`);
}
if (PART === "low" || PART === "all") {
  more = true; left = 20; resetAt = Date.now() + 24000; await open(); await presses(5); const l0 = loads;
  await n(700); const t1 = await toast(); await sleep(2100); const t2 = await toast(), sec = (t) => +(/ in (?:\d+:)?(\d+) (?:s|min)$/.exec(t) || [])[1];
  await page.screenshot({ path: path.join(outDir, "paused.png") });
  ok(/^Paused so that Reddit's rate limit is not exceeded/.test(t1) && sec(t1) - sec(t2) >= 1 && sec(t1) - sec(t2) <= 3 && loads === l0, `3. "${t1}", 2 s later "${t2}"; loads ${loads - l0}`);
  await n(400); const t3 = await toast(); await page.keyboard.press("Escape"); await sleep(1500); const t4 = await toast();
  ok(/^Paused/.test(t3) && t4 === "" && loads === l0, `3. pressed again: "${t3}", nothing asked (${loads - l0}); after Esc: "${t4}"`);
  await n(400); for (let k = 0; k < 120 && !/renewed/.test(await toast()); k++) await sleep(250); const t5 = await toast();
  const a = await n(5000), b = a === 24 ? a : await n(5000); ok(/renewed/.test(t5) && b === 24, `3. renewed: "${t5}"; then n went to ${b} (${loads - l0} loads)`);
}
ok(!errors.length, "no page errors " + JSON.stringify(errors.slice(0, 3)));
console.log(fails.length ? `\n${fails.length} FAILED` : "\nALL PASS");
await ctx.close(); fs.rmSync(profile, { recursive: true, force: true }); process.exit(fails.length ? 1 : 0);
