// PR #49 (dirkaw): saving a post while logged out ("saved" in the top bar, /saved/) and a subreddit's own "read" tab
// (/r/<sub>/read/). The add-on itself, on made-up Reddit pages: the page's requests to Reddit are answered here, so
// nothing is asked of Reddit.
// PART=out, logged out:
//  1. "save" on a listing's posts: "unsave", still after a reload and on the thread's page (counts unchanged); a
//     comment's "save" still asks you to log in. What's kept on disk: what the page needs, not when you last saw it.
//  2. "saved" in the top bar: the saves, the latest first, asking Reddit nothing. A post whose count was seen to grow
//     says "new comments"; "check for new comments" asks once per thread, then "N new". Unsaved there, it's gone.
//     With "Hide posts you've read" on, a saved post you have read is still listed.
//  3. /r/test/read/: the threads read there with new comments, from the subreddit's own page.
//  4. An imported save whose address is javascript: isn't a link that runs; 1,500 saves open within a few seconds.
// PART=in, logged in, Reddit slow to say who you are: posts saved on Reddit say "unsave" from the start; "saved"
//     leads to the profile's saved tab; the subreddit's "read" tab asks about its threads in one request.
//   node saved-check.mjs <ext-dir> <out-dir>     (CHROMIUM=1: Chromium; PART=out|in)  Exits non-zero on failure.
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

const PART = process.env.PART || "all", now = Math.floor(Date.now() / 1000), N = 25, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const extra = {}, count = (i) => 10 + i + (extra[i] || 0), link = (i) => `/r/test/comments/sv${i}/post_${i}/`;
let login = false, meDelay = 0, asks = [];
const iso = (s) => new Date(s * 1000).toISOString();
const post = (i) => `<shreddit-post id="t3_sv${i}" post-type="${i % 2 ? "link" : "text"}" post-title="Post ${i}" author="someone" permalink="${link(i)}" subreddit-name="test" subreddit-prefixed-name="r/test" domain="${i % 2 ? "example.com" : "self.test"}" score="5" comment-count="${count(i)}" created-timestamp="${iso(now - 3600 - i)}" content-href="${i % 2 ? "https://example.com/" + i : R + link(i)}"></shreddit-post>`;
const thread = (i) => `<!doctype html><html><head><title>t</title></head><body><shreddit-app>${post(i)}<shreddit-comment-tree-stats total-comments="${count(i)}" sort="CONFIDENCE"></shreddit-comment-tree-stats><shreddit-comment-tree>` +
  Array.from({ length: 3 }, (_, k) => `<shreddit-comment thingid="t1_c${i}x${k}" depth="0" author="someone" score="3" created="${iso(now - 3000)}" permalink="${link(i)}c${i}x${k}/"><div slot="comment"><p>Comment ${k}</p></div></shreddit-comment>`).join("") + `</shreddit-comment-tree></shreddit-app></body></html>`;
const t3 = (i) => ({ kind: "t3", data: { name: "t3_sv" + i, id: "sv" + i, title: "Post " + i, author: "someone", subreddit: "test", permalink: link(i), url: "https://example.com/" + i, domain: "example.com", is_self: false, score: 5, num_comments: count(i), created_utc: now - 3600 - i, likes: null, saved: i < 3, hidden: false } });
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "orr-saved-"));
const ctx = await launch(profile);
await ctx.route((u) => /(^|\.)(reddit\.com|redd\.it|redditstatic\.com|redditmedia\.com|example\.com)$/.test(u.hostname), async (route) => {
  const q = route.request(), u = new URL(q.url()), p = u.pathname, html = (body, status = 200) => route.fulfill({ status, contentType: "text/html; charset=UTF-8", headers: { "x-ratelimit-remaining": "250", "x-ratelimit-used": "2", "x-ratelimit-reset": "300" }, body }).catch(() => {});
  const json = (o) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(o) }).catch(() => {});
  if (q.resourceType() === "document") return html("<!doctype html><html><head><title>test</title></head><body><shreddit-app></shreddit-app></body></html>");
  if (p === "/api/me.json") { if (meDelay) await sleep(meDelay); return login ? json({ kind: "t2", data: { name: "orr_test_user", modhash: "x", link_karma: 1, comment_karma: 1 } }) : html("blocked", 403); }
  if (!/\.(ico|png)$/.test(p)) asks.push(p); // (not icons)
  if (login && /^\/r\/test\/(hot\/|new\/)?\.json$/.test(p)) return json({ kind: "Listing", data: { after: null, before: null, children: Array.from({ length: N }, (_, i) => t3(i)) } });
  if (login && p === "/api/info.json") return json({ kind: "Listing", data: { children: (u.searchParams.get("id") || "").split(",").map((id) => t3(+id.slice(5))) } });
  if (/\.json$|^\/api\//.test(p)) return login ? json({}) : html("blocked", 403);
  if (/community-more-posts/.test(p)) return html(u.searchParams.get("after") ? "" : Array.from({ length: N }, (_, i) => post(i)).join(""));
  const m = /\/comments\/sv(\d+)\//.exec(p); if (m) return html(thread(+m[1]));
  if (p === "/r/test/") return html("<!doctype html><html><body><shreddit-app></shreddit-app></body></html>");
  return html("", 404);
});
const page = ctx.pages()[0] || (await ctx.newPage());
const errors = []; page.on("pageerror", (e) => errors.push(String(e.message).slice(0, 160)));
const go = async (u, sel) => { await page.goto("about:blank"); asks = []; const t0 = Date.now(); await page.goto(R + u, { waitUntil: "domcontentloaded" }).catch(() => {}); await page.waitForSelector("html.orr-rebuilt " + sel, { timeout: 25000 }).catch(() => {}); const ms = Date.now() - t0; await page.waitForTimeout(1200); return ms; };
const row = (i) => `#siteTable > .thing[data-fullname="t3_sv${i}"]`;
const saveText = (i) => page.evaluate((s) => { const t = document.querySelector(s); return t ? t.querySelector(":scope > .entry .orr-save").textContent : null; }, row(i));
const rows = () => page.evaluate(() => Array.from(document.querySelectorAll("#siteTable > .thing.link")).filter((t) => t.offsetHeight > 0).map((t) => ({ i: +t.getAttribute("data-fullname").slice(5), n: (t.querySelector(".orr-newcount-li") || {}).textContent || "", c: t.querySelector("a.comments").textContent })));
const box = () => page.evaluate(() => (document.querySelector(".orr-read-status") || {}).textContent || "");
const settled = async () => { for (let k = 0; k < 60; k++) { const b = await box(); if (b && !/^Checking/.test(b)) break; await sleep(250); } return box(); };
const disk = async () => (await store(ctx, "local", "get", ["savedPosts"])).savedPosts || {};

if (PART !== "in") {
  // 1.
  await go("/r/test/", ".thing.link");
  const bar = await page.evaluate(() => Array.from(document.querySelectorAll("#sr-header-area .sr-list ul:first-child a"), (a) => a.textContent + " " + a.getAttribute("href")));
  ok(bar.includes("saved /saved/"), `1. the top bar: ${bar.join(", ")}`);
  await page.click(row(2) + " .orr-save"); await sleep(1100); const toast = await page.evaluate(() => (document.getElementById("orr-toast") || {}).textContent); await page.click(row(5) + " .orr-save"); await sleep(1100); await page.click(row(7) + " .orr-save"); await sleep(600);
  ok([await saveText(2), await saveText(5), await saveText(7), await saveText(3)].join() === "unsave,unsave,unsave,save" && /^Saved in this browser/.test(toast || ""), `1. saved three posts: they say ${[await saveText(2), await saveText(5), await saveText(7)].join(", ")}, another "${await saveText(3)}"; the first says "${toast}"`);
  await go("/r/test/", ".thing.link"); const again = [await saveText(2), await saveText(5), await saveText(7), await saveText(3)];
  ok(again.join() === "unsave,unsave,unsave,save", `1. the listing loaded again, nothing changed on Reddit: ${again.join(", ")}`);
  await page.screenshot({ path: path.join(outDir, "listing-again.png") });
  await go(link(5), ".commentarea .thing.comment"); const th = await saveText(5);
  ok(th === "unsave", `1. the thread's own page: "${th}"`);
  await page.click(".commentarea .thing.comment .orr-save").catch(() => {}); await sleep(500);
  const cs = await page.evaluate(() => document.querySelector(".commentarea .thing.comment .orr-save").textContent), d1 = await disk();
  ok(cs === "save" && Object.keys(d1).sort().join() === "t3_sv2,t3_sv5,t3_sv7", `1. a comment's "save" stays "${cs}" (log in for those); on disk: ${Object.keys(d1).join(", ")}`);
  ok(!Object.values(d1).some((r) => "nAt" in r), `1. what's kept of one: ${JSON.stringify(d1.t3_sv5)}`);
  // 2.
  extra[2] = 4; extra[7] = 1; await go("/r/test/", ".thing.link"); // (seen in a listing: grown)
  await store(ctx, "sync", "set", { hideRead: true }); // ("Hide posts you've read": 5 was read, and still belongs on the saved page)
  await go("/saved/", ".orr-saved-page"); let r = await rows(), b = await settled();
  ok(r.map((x) => x.i).join() === "7,5,2" && r.map((x) => x.n).join() === "new comments,,new comments" && !asks.length, `2. /saved/: ${JSON.stringify(r)}, asking Reddit ${asks.length} times ${asks.join(" ")}; the box: "${b}"`);
  await page.screenshot({ path: path.join(outDir, "saved.png") });
  extra[2] = 6; asks = []; await page.click(".orr-read-status a").catch(() => {}); await sleep(300); b = await settled(); r = await rows();
  ok(r.map((x) => x.n).join() === "1 new,,6 new" && asks.length === 3, `2. "check for new comments": ${JSON.stringify(r)}, ${asks.length} requests; the box: "${b}"`);
  await page.click(row(7) + " .orr-save"); await sleep(700); const d2 = await disk(), b2 = await box();
  ok(await saveText(7) === "save" && Object.keys(d2).sort().join() === "t3_sv2,t3_sv5", `2. unsaved there: "${await saveText(7)}", left on disk: ${Object.keys(d2).join(", ")}; the box: "${b2}"`);
  await store(ctx, "sync", "set", { hideRead: false });
  // 3. (three threads read, two of them with new comments since)
  for (const i of [10, 11, 12]) await go(link(i), ".commentarea .thing.comment"); extra[10] = 3; extra[12] = 2;
  await go("/r/test/", ".thing.link"); await page.waitForTimeout(300); asks = []; await page.click(".tabmenu .orr-read-tab a"); await page.waitForSelector(".orr-read-page", { timeout: 15000 }).catch(() => {}); await sleep(500); b = await settled(); await sleep(400); r = await rows();
  const at = await page.evaluate(() => ({ p: location.pathname, tab: (document.querySelector(".tabmenu li.selected") || {}).textContent, count: (document.querySelector(".orr-read-count") || {}).textContent }));
  ok(at.p === "/r/test/read/" && at.tab === "read" && r.map((x) => x.i + ":" + x.n).join() === "12:2 new,10:3 new", `3. "read" tab: ${at.p}, tab "${at.tab}", ${JSON.stringify(r)}; "${at.count}"; the box: "${b}"; asked: ${asks.join(" ") || "nothing"}`);
  await page.screenshot({ path: path.join(outDir, "sub-read.png") });
  await page.setViewportSize({ width: 400, height: 800 }); await sleep(500); await page.screenshot({ path: path.join(outDir, "sub-read-narrow.png") });
  const wide = await page.evaluate(() => document.documentElement.scrollWidth); await page.setViewportSize({ width: 1400, height: 900 }); console.log(`  (400 px wide: the page is ${wide} px)`);
  // 4.
  const many = {}; for (let i = 0; i < 1500; i++) many["t3_mm" + i.toString(36)] = { at: now - i, title: "Saved " + i, url: i === 1 ? "javascript:window.orrBad=1" : "https://example.com/m" + i, sr: "test", permalink: i === 2 ? "javascript:window.orrBad=1" : "/r/test/comments/mm" + i.toString(36) + "/x/", author: "someone", created: now - 9999, domain: "example.com", nsfw: false, flair: "", c: 5, n: i % 2 ? 9 : 5 };
  await store(ctx, "local", "set", { savedPosts: many });
  const ms = await go("/saved/", ".orr-saved-page"); r = await rows();
  const hrefs = await page.evaluate(() => Array.from(document.querySelectorAll('#siteTable a[href^="javascript:" i]')).filter((a) => /orrBad/.test(a.getAttribute("href"))).length);
  ok(hrefs === 0, `4. imported saves with javascript: addresses: ${hrefs} links that would run them`);
  ok(r.length === 1500 && ms < 6000, `4. 1,500 saves: ${r.length} listed in ${ms} ms, ${r.filter((x) => x.n).length} with "new comments"; the box: "${await box()}"`);
}
if (PART !== "out") {
  login = true; meDelay = 2500; await store(ctx, "local", "set", { savedPosts: {} });
  await page.goto("about:blank"); await page.goto(R + "/r/test/", { waitUntil: "domcontentloaded" }).catch(() => {}); await page.waitForSelector("html.orr-rebuilt .thing.link", { timeout: 25000 }).catch(() => {});
  const early = await page.evaluate(() => ({ known: document.documentElement.classList.contains("orr-logged-in"), t: Array.from(document.querySelectorAll("#siteTable > .thing.link .orr-save"), (a) => a.textContent).slice(0, 4).join() }));
  await page.waitForTimeout(4000); const late = await page.evaluate(() => ({ known: document.documentElement.classList.contains("orr-logged-in"), t: Array.from(document.querySelectorAll("#siteTable > .thing.link .orr-save"), (a) => a.textContent).slice(0, 4).join(), saved: (Array.from(document.querySelectorAll("#sr-header-area a")).find((a) => a.textContent === "saved") || document.body).getAttribute("href") }));
  ok(late.known && early.t === "unsave,unsave,unsave,save" && late.t === early.t, `5. logged in, me.json slow: the first posts say ${early.t} (login known: ${early.known}), later ${late.t} (${late.known})`);
  ok(late.saved === "/user/orr_test_user/saved/", `5. "saved" in the top bar leads to ${late.saved}`);
  meDelay = 0; const v = (c, p) => ({ t: now - 600, c, p }); await store(ctx, "local", "set", { threadVisits: { t3_sv4: v(5, "test/post_4"), t3_sv6: v(16, "test/post_6"), t3_sv8: v(1, "other/post_8") } });
  await go("/r/test/read/", ".orr-read-page"); const b = await settled(), r = await rows();
  ok(r.map((x) => x.i + ":" + x.n).join() === "4:9 new" && asks.filter((p) => p === "/api/info.json").length === 1 && !asks.some((p) => /comments/.test(p)), `5. the subreddit's "read" tab: ${JSON.stringify(r)}, not the thread read elsewhere; the box: "${b}"; asked: ${asks.join(" ")}`);
  meDelay = 0; await page.goto("about:blank"); await page.goto(R + "/saved/", { waitUntil: "domcontentloaded" }).catch(() => {}); await page.waitForURL("**/user/orr_test_user/saved/", { timeout: 10000 }).catch(() => {});
  ok(page.url() === R + "/user/orr_test_user/saved/", `5. /saved/ goes to ${page.url()}`);
}
ok(!errors.length, "no page errors " + JSON.stringify(errors.slice(0, 3)));
console.log(fails.length ? `\n${fails.length} FAILED` : "\nALL PASS");
await ctx.close(); fs.rmSync(profile, { recursive: true, force: true }); process.exit(fails.length ? 1 : 0);
