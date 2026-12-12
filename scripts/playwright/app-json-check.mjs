// An interactive app post (Devvit) from Reddit's JSON — logged in, where the add-on builds pages
// from .json — shows its app (2026-12-12: "make it so i can see the charts in
// r/AlignmentChartFills/top/?t=all when expanded"). Reddit's JSON carries none of the app: an app
// post is a text post whose text is the developer's fallback with Reddit's notice under it —
// "This post contains content not supported on old Reddit. Click here to view the full post" —
// and that notice was all the preview showed. The post's own page carries the app's element.
// This fakes the logged-in JSON (no login needed): it reads a few app posts from Reddit's own
// listing page, then answers the add-on's .json requests with what Reddit's JSON says about them
// (plus one plain text post), and checks:
//  1. the listing doesn't show Reddit's notice, and a closed preview doesn't fetch or start anything;
//  2. opening an app post's preview starts its app (Reddit's frame from *.devvit.net, at its height);
//  3. a plain text post's preview still shows its own text, at once;
//  4. the app post's thread page (its JSON faked too) runs the app in the post, no notice.
//   node app-json-check.mjs <ext-dir> <out-dir> [<listing URL>]   CHROMIUM=1: Chromium.
import "./hidden-display.mjs"; // keep browser windows off the desktop (Wayland)
import { firefox, chromium } from "playwright";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const [extDir, outDir, urlArg] = process.argv.slice(2);
const LIST_URL = urlArg || "https://www.reddit.com/r/AlignmentChartFills/top/?t=all";
fs.mkdirSync(outDir, { recursive: true });
const CHROMIUM = process.env.CHROMIUM === "1";
const PORT = 6000 + Math.floor(Math.random() * 1000);
const fails = [];
const ok = (cond, msg) => { if (!cond) fails.push(msg); console.log((cond ? "PASS " : "FAIL ") + msg); };
const NOTICE = "This post contains content not supported on old Reddit.";

const profile = fs.mkdtempSync(path.join(os.tmpdir(), "orr-appjson-"));
const ctx = CHROMIUM ? await chromium.launchPersistentContext(profile, { channel: "chromium", headless: false, viewport: { width: 1400, height: 1000 },
  args: [`--disable-extensions-except=${path.resolve(extDir)}`, `--load-extension=${path.resolve(extDir)}`, "--window-position=-3000,0"] })
  : await firefox.launchPersistentContext(profile, { headless: false, viewport: { width: 1400, height: 1000 }, args: ["-start-debugger-server", String(PORT)],
    firefoxUserPrefs: { "devtools.debugger.remote-enabled": true, "devtools.debugger.prompt-connection": false, "devtools.chrome.enabled": true, "xpinstall.signatures.required": false } });
function rdpInstall(dir) { return new Promise((resolve, reject) => { const sock = net.connect(PORT, "127.0.0.1"); let buf = "", step = 0;
  const send = (o) => { const s = JSON.stringify(o); sock.write(Buffer.byteLength(s) + ":" + s); };
  sock.on("data", (d) => { buf += d.toString("utf8"); for (;;) { const c = buf.indexOf(":"); if (c < 0) return; const len = parseInt(buf.slice(0, c), 10); if (buf.length < c + 1 + len) return;
    const m = JSON.parse(buf.slice(c + 1, c + 1 + len)); buf = buf.slice(c + 1 + len);
    if (step === 0) { step = 1; send({ to: "root", type: "getRoot" }); } else if (step === 1 && m.addonsActor) { step = 2; send({ to: m.addonsActor, type: "installTemporaryAddon", addonPath: dir }); }
    else if (step === 2 && (m.addon || m.error)) { sock.end(); m.error ? reject(new Error(m.error)) : resolve(m.addon); } } });
  sock.on("error", reject); }); }
if (!CHROMIUM) for (let i = 0; i < 20; i++) { try { await rdpInstall(path.resolve(extDir)); break; } catch (e) { if (i === 19) throw e; await new Promise((r) => setTimeout(r, 500)); } }
const done = async (code) => { await ctx.close(); fs.rmSync(profile, { recursive: true, force: true }); process.exit(code); };

const page = await ctx.newPage();
page.on("console", (m) => { if (/Classic Layout/.test(m.text())) console.log("console:", m.text().slice(0, 200)); });
await page.goto("https://www.reddit.com/", { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {}); // (Reddit's first-visit check)
await page.waitForSelector("html.orr-rebuilt #siteTable .thing.link", { timeout: 40000 }).catch(() => {});
await page.waitForTimeout(1500);

// The app posts on Reddit's own listing page, as Reddit's JSON would describe them.
const posts = await page.evaluate(async ({ u, notice }) => {
  const html = await (await fetch(u, { credentials: "include" })).text();
  const doc = new DOMParser().parseFromString(html, "text/html");
  return Array.from(doc.querySelectorAll("shreddit-post[post-type='customPost']")).slice(0, 4).map((el) => {
    const a = (n) => el.getAttribute(n) || "";
    const permalink = a("permalink");
    const sub = a("subreddit-prefixed-name").replace(/^r\//, "");
    const id = a("id").replace(/^t3_/, "");
    const full = "https://www.reddit.com" + permalink;
    return {
      kind: "t3",
      data: {
        id, name: "t3_" + id, title: a("post-title"), author: a("author"), subreddit: sub, subreddit_name_prefixed: "r/" + sub,
        permalink, url: full, domain: "self." + sub, is_self: true, score: +a("score") || 1, ups: +a("score") || 1, num_comments: +a("comment-count") || 0,
        created_utc: Date.parse(a("created-timestamp")) / 1000 || Date.now() / 1000, thumbnail: "self", over_18: false, spoiler: false, stickied: false,
        // Reddit's JSON for an app post: the developer's text fallback, then Reddit's notice
        selftext: `Pick a square in the chart!\n\n${notice} [Click here to view the full post](${full})`,
        selftext_html: `<!-- SC_OFF --><div class="md"><p>Pick a square in the chart!</p>\n\n<p>${notice} <a href="${full}">Click here to view the full post</a></p>\n</div><!-- SC_ON -->`,
      },
    };
  });
}, { u: LIST_URL, notice: NOTICE }).catch((e) => { console.log("  (couldn't read Reddit's listing: " + e.message.split("\n")[0] + ")"); return []; });
console.log("app posts on Reddit's page:", posts.map((p) => p.data.name + " " + JSON.stringify(p.data.title.slice(0, 40))).join(", "));
if (!posts.length) { await page.screenshot({ path: path.join(outDir, "no-posts.png") }).catch(() => {}); console.log("NOT TESTED: no app posts read from", LIST_URL); await done(0); }
const plain = { kind: "t3", data: { ...posts[0].data, id: "orrplain", name: "t3_orrplain", title: "A plain text post (synthetic)", permalink: posts[0].data.permalink.replace(/comments\/[a-z0-9]+\/[^/]*\//, "comments/orrplain/plain/"),
  selftext: "Just text.", selftext_html: '<!-- SC_OFF --><div class="md"><p>Just text, shown at once.</p>\n</div><!-- SC_ON -->' } };
plain.data.url = "https://www.reddit.com" + plain.data.permalink;
const listing = { kind: "Listing", data: { after: null, before: null, dist: posts.length + 1, children: [...posts, plain] } };
const byId = new Map([...posts, plain].map((p) => [p.data.id, p]));

// Answer the add-on's .json requests (logged out they'd be refused): the listing and the threads
// from the posts above; anything else a plain JSON 404, so the add-on stays on its JSON path.
let jsonHits = 0;
await ctx.route(/\/\.json(\?|$)|\.json\?/, (route) => {
  const u = new URL(route.request().url());
  const json = (body, status = 200) => route.fulfill({ status, contentType: "application/json; charset=UTF-8", body: JSON.stringify(body) });
  if (/\/r\/[^/]+\/top\/\.json$/.test(u.pathname)) { jsonHits++; return json(listing); }
  const m = /\/comments\/([a-z0-9]+)\//.exec(u.pathname);
  if (m && byId.has(m[1])) { jsonHits++; return json([{ kind: "Listing", data: { children: [byId.get(m[1])] } }, { kind: "Listing", data: { children: [] } }]); }
  return json({ message: "Not Found", error: 404 }, 404);
});

const frameHeights = (scope) => page.evaluate((sel) => {
  const root = document.querySelector(sel); if (!root) return null;
  const f = []; const walk = (r) => { r.querySelectorAll("iframe").forEach((x) => { if (/devvit\.net/.test(x.src)) f.push(Math.round(x.getBoundingClientRect().height)); }); r.querySelectorAll("*").forEach((e) => e.shadowRoot && walk(e.shadowRoot)); };
  walk(root); return f;
}, scope);

// 1. the listing
await page.goto(LIST_URL, { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
await page.waitForSelector("html.orr-rebuilt #siteTable .thing.link", { timeout: 40000 }).catch(() => {});
await page.waitForTimeout(2500);
const L = await page.evaluate(({ ids, notice }) => ({
  things: ids.map((id) => { const t = document.getElementById("thing_" + id); return t ? { lazy: t.getAttribute("data-orr-lazyexp"), started: !!t.querySelector("devvit2-surface") } : null; }),
  notice: document.body.innerHTML.includes(notice),
}), { ids: posts.map((p) => p.data.name), notice: NOTICE });
console.log("  listing:", JSON.stringify({ jsonHits, ...L }));
if (!jsonHits || !L.things[0]) { await page.screenshot({ path: path.join(outDir, "no-listing.png") }).catch(() => {}); ok(false, "1. the listing was built from the (faked) JSON — not tested (screenshot: no-listing.png)"); await done(1); }
ok(!L.notice, "1. Reddit's \"not supported on old Reddit\" notice isn't on the page");
ok(L.things.every((t) => t && t.lazy === "1" && !t.started), "1. each app post's closed preview waits to be opened (nothing fetched or started)");

// 2. open the first app post's preview
const first = "thing_" + posts[0].data.name;
await page.evaluate((id) => document.getElementById(id).scrollIntoView({ block: "start" }), first);
await page.click(`#${first} .expando-button`);
let F = null;
for (let t = 0; t < 25000; t += 1000) { await page.waitForTimeout(1000); F = await frameHeights("#" + first); if ((F && F[0]) >= 300) break; }
const note2 = await page.evaluate((id) => { const t = document.getElementById(id); const n = t.querySelector(".orr-app-note"); return { note: n ? !n.hidden : null, notice: t.innerHTML.includes("not supported on old Reddit"), defined: (t.querySelector("devvit2-surface") || { matches: () => false }).matches(":defined") }; }, first);
console.log("  opened:", JSON.stringify({ frames: F, ...note2 }));
ok((F && F[0]) >= 300 && note2.defined && note2.note === false && !note2.notice, `2. opening the preview starts the app (frame ${F && F[0]}px high, the "open it on Reddit" note hidden)`);
await page.waitForTimeout(1500);
await page.locator("#" + first).screenshot({ path: path.join(outDir, "listing-app.png") }).catch(() => {});
if (posts[1]) { // (and a second one, for the screenshot: the top post's chart is empty on purpose)
  const second = "thing_" + posts[1].data.name;
  await page.evaluate((id) => document.getElementById(id).scrollIntoView({ block: "start" }), second);
  await page.click(`#${second} .expando-button`);
  let F2 = null;
  for (let t = 0; t < 25000; t += 1000) { await page.waitForTimeout(1000); F2 = await frameHeights("#" + second); if ((F2 && F2[0]) >= 300) break; }
  ok((F2 && F2[0]) >= 300, `2. so does a second one's (frame ${F2 && F2[0]}px high)`);
  await page.waitForTimeout(2500);
  await page.locator("#" + second).screenshot({ path: path.join(outDir, "listing-app2.png") }).catch(() => {});
}

// 3. the plain text post
await page.evaluate(() => document.getElementById("thing_t3_orrplain").scrollIntoView({ block: "center" }));
await page.click("#thing_t3_orrplain .expando-button");
await page.waitForTimeout(400);
const P = await page.evaluate(() => { const t = document.getElementById("thing_t3_orrplain"); const ex = t.querySelector(".expando"); return { lazy: t.getAttribute("data-orr-lazyexp"), text: ex ? ex.innerText.trim() : null }; });
ok(!P.lazy && P.text === "Just text, shown at once.", `3. a plain text post's preview shows its own text at once (${JSON.stringify(P)})`);

// 4. the app post's thread page
await page.goto("https://www.reddit.com" + posts[0].data.permalink, { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
await page.waitForSelector("html.orr-rebuilt .commentarea", { timeout: 40000 }).catch(() => {});
let T = null;
for (let t = 0; t < 30000; t += 1000) { await page.waitForTimeout(1000); T = await frameHeights("#siteTable"); if ((T && T[0]) >= 300) break; }
const T2 = await page.evaluate((notice) => { const n = document.querySelector("#siteTable .orr-app-note"); return { rebuilt: document.documentElement.classList.contains("orr-rebuilt"), commentarea: !!document.querySelector(".commentarea"), note: n ? !n.hidden : null, notice: (document.getElementById("siteTable") || document.body).innerHTML.includes(notice) }; }, NOTICE);
console.log("  thread:", JSON.stringify({ frames: T, ...T2 }));
ok(T2.rebuilt && T2.commentarea && (T && T.length === 1 && T[0] >= 300) && T2.note === false && !T2.notice, `4. the thread page runs the app in the post (frames ${JSON.stringify(T)}), no notice`);
await page.waitForTimeout(1500);
await page.screenshot({ path: path.join(outDir, "thread.png") }).catch(() => {});

console.log(fails.length ? `\n${fails.length} FAILED` : "\nALL PASS");
await done(fails.length ? 1 : 0);
