// Logged out, nothing about what you read is written to disk (2026-12-03: a user whose browser
// clears all history and data on exit found the add-on's records still there — a browser never
// clears an add-on's storage). The records — threads and posts opened, comments collapsed,
// recent subreddits, per-subreddit comment sorts, subreddits' looks, the over-18 answer, a
// rate-limit cooldown — go to storage.session (the browser session's memory) logged out, and
// stay in storage.local logged in. Reads the add-on's own storage (Firefox: over the debugging
// protocol from its background page; Chromium: from its options page). CHROMIUM=1: Chromium.
//  1. records an older version left in storage.local (seeded) move to the session memory on the
//     first page where Reddit says you're logged out;
//  2. logged out, browsing (a themed subreddit, a thread sorted by new, collapsing a comment)
//     writes none of it to storage.local — all of it to storage.session;
//     (the subreddit's look only when old reddit's page for it isn't refused: else untested);
//  3. the page still uses them: the thread shows as visited on the listing;
//  4. (Chromium) after the browser restarts, they're all gone: the thread isn't marked visited;
//  5. logged in (a stand-in me.json), the same records are kept in storage.local, and the
//     older ones stay there.
//   node records-check.mjs <ext-dir> <out-dir>       Exits non-zero on failure.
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
const SUB = "technology";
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
function addonEval(js) { let step = 0; return rdp((m, send) => {
  if (step === 0) { step = 1; send({ to: "root", type: "listAddons" }); }
  else if (step === 1 && m.addons) { step = 2; send({ to: m.addons.find((a) => a.id === ADDON_ID).actor, type: "getWatcher" }); }
  else if (step === 2 && m.actor) { step = 3; send({ to: m.actor, type: "watchTargets", targetType: "frame" }); }
  else if (step === 3 && m.type === "target-available-form" && /^moz-extension:.*_generated_background_page/.test(m.target.url || "")) { step = 4; send({ to: m.target.consoleActor, type: "evaluateJSAsync", text: js, mapped: { await: true } }); }
  else if (step === 4 && m.type === "evaluationResult") { if (m.hasException || m.topLevelAwaitRejected) throw new Error("addonEval: " + JSON.stringify(m.exceptionMessage || "rejected")); return m.result === undefined ? null : m.result; }
  else if (m.error) throw new Error(m.error + ": " + (m.message || "")); }); }
// the add-on's storage, as the add-on itself sees it
async function store(ctx, area, op = "get", arg = null) {
  // (a subreddit's look is summed up as true: its stylesheet is long, and Firefox's debugging
  // protocol hands back a long string as a handle rather than the text)
  const js = `${CHROMIUM ? "chrome" : "browser"}.storage.${area}.${op}(${JSON.stringify(arg)}).then((x) => JSON.stringify(x == null ? null : ` +
    `Object.fromEntries(Object.entries(x).map(([k, v]) => [k, /^orrSubTheme:/.test(k) ? true : v]))))`;
  if (!CHROMIUM) return JSON.parse(await addonEval(js) || "null");
  let sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent("serviceworker", { timeout: 10000 });
  const id = new URL(sw.url()).host;
  const p = await ctx.newPage();
  await p.goto(`chrome-extension://${id}/options.html`).catch(() => {});
  const r = await p.evaluate(js);
  await p.close();
  return JSON.parse(r || "null");
}
const SEED = {
  threadVisits: { t3_seedold: { t: 1790000000, c: 5 } }, visitedPosts: { t3_seedold: 1790000000 }, recentSubs: ["seedsub"],
  commentSorts: { seedsub: "top" }, collapsedComments: { t3_seedold: ["t1_seedc"] }, over18: true,
  "orrSubTheme:seedsub": { key: "seedsub", name: "seedsub", css: "", header: null }, orrSubThemeIdx: ["seedsub"],
};
const RECORD_RE = /^(threadVisits|visitedPosts|collapsedComments|commentSorts|recentSubs|over18|rl429|rl429site|orrSubThemeIdx|orrSubTheme:.+)$/;
const has = (o, k) => !!o && Object.prototype.hasOwnProperty.call(o, k);

async function browse(page) {
  await page.goto(R + "/", { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {}); // (Reddit's first-visit check)
  await page.waitForSelector("html.orr-rebuilt #siteTable .thing.link", { timeout: 40000 }).catch(() => {});
  await page.waitForTimeout(1500);
  await page.goto(R + "/r/" + SUB + "/", { waitUntil: "domcontentloaded" }).catch(() => {});
  await page.waitForSelector("html.orr-rebuilt #siteTable .thing.link", { timeout: 40000 }).catch(() => {});
  await page.waitForTimeout(2500);
  const t = await page.evaluate(() => { const p = [...document.querySelectorAll("#siteTable .thing.link:not(.stickied)")].find((x) => (parseInt(x.getAttribute("data-comments"), 10) || 0) > 5); return p && { t3: p.getAttribute("data-fullname"), href: p.getAttribute("data-permalink") }; });
  if (!t) return null;
  await page.goto(R + t.href + "?sort=new", { waitUntil: "domcontentloaded" }).catch(() => {});
  await page.waitForSelector("html.orr-rebuilt .thing.comment", { timeout: 40000 }).catch(() => {});
  await page.waitForTimeout(2000);
  t.c1 = await page.evaluate(() => { const c = document.querySelector(".commentarea .thing.comment"); const a = c && c.querySelector(":scope > .entry .expand"); if (a) a.click(); return c && c.getAttribute("data-fullname"); });
  await page.waitForTimeout(2500); // (writes wait for me.json)
  return t;
}

// ---- logged out
let profile = fs.mkdtempSync(path.join(os.tmpdir(), "orr-rec-"));
let ctx = await launch(profile);
let page = await ctx.newPage();
if (CHROMIUM) await page.waitForTimeout(1000);
await store(ctx, "local", "set", SEED); // (what an earlier version left behind)
const t = await browse(page);
if (!t) { console.log("NOT TESTED: no thread found on r/" + SUB); await ctx.close(); process.exit(0); }
console.log("thread:", t.t3, t.href, "collapsed:", t.c1);
let local = await store(ctx, "local", "get", null) || {};
let sess = await store(ctx, "session", "get", null) || {};
const localRecords = Object.keys(local).filter((k) => RECORD_RE.test(k));
console.log("local record keys:", localRecords.join(", ") || "none", "| moved flag:", local.orrRecordsMoved, "| session keys:", Object.keys(sess).join(", "));
ok(!Object.keys(SEED).some((k) => has(local, k)) && local.orrRecordsMoved === true && has(sess.threadVisits, "t3_seedold") && (sess.recentSubs || []).includes("seedsub") && has(sess, "orrSubTheme:seedsub") && sess.over18 === true,
  `logged out: the records an older version left on disk moved to the session memory (local: ${localRecords.join(", ") || "none"})`);
ok(localRecords.length === 0, `logged out: nothing written to disk (${localRecords.join(", ") || "no record keys in storage.local"})`);
// A subreddit's look comes from old reddit's page for it, which Reddit sometimes refuses
// logged out (403, for hours; 2026-12-15): then there's no look to keep, and that part is untested.
const oldStatus = await page.evaluate((sub) => fetch("/r/" + sub + "+" + sub + "/", { credentials: "include", headers: { Accept: "text/html" } })
  .then((r) => { try { r.body.cancel(); } catch (e) { /* */ } return r.status; }).catch(() => 0), SUB);
const lookTestable = oldStatus === 200 || has(sess, "orrSubTheme:" + SUB);
if (!lookTestable) console.log(`NOT TESTED: r/${SUB}'s look in the session memory (old reddit's page for it was refused: HTTP ${oldStatus})`);
ok(has(sess.threadVisits, t.t3) && has(sess.visitedPosts, t.t3) && (sess.recentSubs || []).some((s) => s.toLowerCase() === SUB) &&
   (sess.commentSorts || {})[SUB] === "new" && has(sess.collapsedComments, t.t3) && (!lookTestable || has(sess, "orrSubTheme:" + SUB)),
  `logged out: they're in the session memory (thread ${has(sess.threadVisits, t.t3)}, post ${has(sess.visitedPosts, t.t3)}, recent subs ${JSON.stringify(sess.recentSubs)}, comment sort ${(sess.commentSorts || {})[SUB]}, collapsed ${has(sess.collapsedComments, t.t3)}, look ${has(sess, "orrSubTheme:" + SUB)})`);
await page.goto(R + "/r/" + SUB + "/", { waitUntil: "domcontentloaded" }).catch(() => {});
await page.waitForSelector("html.orr-rebuilt #siteTable .thing.link", { timeout: 40000 }).catch(() => {});
await page.waitForTimeout(1500);
const visited = await page.evaluate((t3) => { const p = document.querySelector(`#siteTable .thing.link[data-fullname="${t3}"]`); return p ? p.classList.contains("orr-visited") : null; }, t.t3);
ok(visited === true, `the page still uses them: the thread shows as visited on r/${SUB} (${visited})`);

if (CHROMIUM) { // 4: restart the browser — the session memory is gone
  await ctx.close();
  ctx = await launch(profile);
  page = await ctx.newPage();
  await page.goto(R + "/r/" + SUB + "/", { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
  await page.waitForSelector("html.orr-rebuilt #siteTable .thing.link", { timeout: 40000 }).catch(() => {});
  await page.waitForTimeout(2500);
  const v2 = await page.evaluate((t3) => { const p = document.querySelector(`#siteTable .thing.link[data-fullname="${t3}"]`); return p ? p.classList.contains("orr-visited") : "not on the page"; }, t.t3);
  const s2 = await store(ctx, "session", "get", null) || {};
  const l2 = await store(ctx, "local", "get", null) || {};
  ok(!has(s2.threadVisits, t.t3) && !has(l2.threadVisits, t.t3) && v2 !== true, `after the browser restarts, they're gone: the thread isn't marked visited (${v2}); no record of it anywhere`);
}
await ctx.close();
fs.rmSync(profile, { recursive: true, force: true });

// ---- logged in (a stand-in me.json)
profile = fs.mkdtempSync(path.join(os.tmpdir(), "orr-rec-"));
ctx = await launch(profile);
await ctx.route((u) => u.hostname === "www.reddit.com" && /\/api\/me\.json$/.test(u.pathname), (route) => route.fulfill({ status: 200, contentType: "application/json",
  body: JSON.stringify({ name: "orr_test_user", link_karma: 1, comment_karma: 2, modhash: "", has_mail: false, inbox_count: 0, created_utc: 1.6e9 }) }));
page = await ctx.newPage();
if (CHROMIUM) await page.waitForTimeout(1000);
await store(ctx, "local", "set", SEED);
const t2 = await browse(page);
if (!t2) ok(false, "logged in: found a thread to open");
else {
  local = await store(ctx, "local", "get", null) || {};
  sess = await store(ctx, "session", "get", null) || {};
  ok(has(local.threadVisits, t2.t3) && has(local.visitedPosts, t2.t3) && (local.recentSubs || []).some((s) => s.toLowerCase() === SUB) && (local.commentSorts || {})[SUB] === "new" &&
     has(local.threadVisits, "t3_seedold") && local.orrRecordsMoved === true && !has(sess.threadVisits, t2.t3),
    `logged in: the records are kept on disk, and the older ones stay (thread ${has(local.threadVisits, t2.t3)}, seed ${has(local.threadVisits, "t3_seedold")}, session ${has(sess.threadVisits, t2.t3)})`);
}
await ctx.close();
fs.rmSync(profile, { recursive: true, force: true });
console.log(fails.length ? `\n${fails.length} FAILED` : "\nALL PASS");
process.exit(fails.length ? 1 : 0);
