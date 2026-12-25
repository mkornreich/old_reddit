// "open on TikTok" under a TikTok preview (2026-12-24): TikTok's servers sometimes send its player junk
// instead of the video ("Player error": see tiktok-embed-check.mjs), so the video's own page is linked.
// The add-on itself, on made-up Reddit pages: the pages' requests to Reddit are answered here (a fake login,
// a listing and a thread), so nothing is asked of Reddit. TikTok's frame and page are the real ones.
//  1. A thread: each TikTok link in a comment has one preview, with the link under its frame, made from
//     the video's ID: with the name when the address has one, without its ?tracking, and always on
//     tiktok.com, whatever address the ID came in. A YouTube preview has no such link.
//  2. A listing: a TikTok post's expando has the link under the frame; closed and opened again, one of each.
//  3. Clicked, it opens the video's page on TikTok in a new tab, and the listing stays.
//   node tiktok-link-check.mjs <ext-dir> <out-dir>     (CHROMIUM=1: Chromium)  Exits non-zero on failure.
import "./hidden-display.mjs"; // keep browser windows off the desktop (Wayland)
import { firefox, chromium } from "playwright";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const [extDir, outDir] = process.argv.slice(2), CHROMIUM = process.env.CHROMIUM === "1", R = "https://www.reddit.com";
fs.mkdirSync(outDir, { recursive: true });
const PORT = 6000 + Math.floor(Math.random() * 1000), profile = fs.mkdtempSync(path.join(os.tmpdir(), "orr-ttl-"));
let fails = 0; const ok = (c, m) => { if (!c) fails++; console.log((c ? "PASS " : "FAIL ") + m); };
const ctx = CHROMIUM ? await chromium.launchPersistentContext(profile, { channel: "chromium", headless: false, viewport: { width: 1400, height: 900 },
  args: [`--disable-extensions-except=${path.resolve(extDir)}`, `--load-extension=${path.resolve(extDir)}`, "--window-position=-3000,0"] })
  : await firefox.launchPersistentContext(profile, { headless: false, viewport: { width: 1400, height: 900 }, args: ["-start-debugger-server", String(PORT)],
    firefoxUserPrefs: { "devtools.debugger.remote-enabled": true, "devtools.debugger.prompt-connection": false, "devtools.chrome.enabled": true, "xpinstall.signatures.required": false } });
function rdpInstall(dir) { return new Promise((resolve, reject) => { const sock = net.connect(PORT, "127.0.0.1"); let buf = Buffer.alloc(0), step = 0;
  const send = (o) => { const s = JSON.stringify(o); sock.write(Buffer.byteLength(s) + ":" + s); };
  sock.on("error", reject);
  sock.on("data", (d) => { buf = Buffer.concat([buf, d]); for (;;) { const c = buf.indexOf(58); if (c < 0) return; const len = parseInt(buf.subarray(0, c).toString(), 10); if (buf.length < c + 1 + len) return;
    const m = JSON.parse(buf.subarray(c + 1, c + 1 + len).toString("utf8")); buf = buf.subarray(c + 1 + len);
    if (step === 0) { step = 1; send({ to: "root", type: "getRoot" }); }
    else if (step === 1 && m.addonsActor) { step = 2; send({ to: m.addonsActor, type: "installTemporaryAddon", addonPath: dir }); }
    else if (step === 2 && (m.addon || m.error)) { sock.end(); m.error ? reject(new Error(m.error)) : resolve(); } } }); }); }
if (!CHROMIUM) for (let i = 0; ; i++) { try { await rdpInstall(path.resolve(extDir)); break; } catch (e) { if (i > 18) throw e; await new Promise((r) => setTimeout(r, 500)); } }

const ID = "7722646552400891167", ID2 = "6718335390845095173", now = Math.floor(Date.now() / 1000);
const post = { name: "t3_ttok1", id: "ttok1", title: "A TikTok post", author: "someone", subreddit: "test", subreddit_name_prefixed: "r/test", subreddit_id: "t5_x", score: 5, ups: 5, upvote_ratio: 1, num_comments: 5,
  created_utc: now - 7200, permalink: "/r/test/comments/ttok1/a_tiktok_post/", url: `https://www.tiktok.com/@scout2015/video/${ID}?is_from_webapp=1&sender_device=pc`, domain: "tiktok.com", is_self: false, selftext: "", selftext_html: null, thumbnail: "default", over_18: false, spoiler: false, stickied: false, likes: null, saved: false, hidden: false };
const CASES = [ // [address in the comment, where its link should go]
  [`https://www.tiktok.com/@scout2015/video/${ID}?is_from_webapp=1`, `https://www.tiktok.com/@scout2015/video/${ID}`],
  [`https://www.tiktok.com/v/${ID2}`, `https://www.tiktok.com/@/video/${ID2}`],
  [`https://example.com/?u=tiktok.com/@a.b-c_d/video/${ID2}`, `https://www.tiktok.com/@a.b-c_d/video/${ID2}`],
  [`https://www.tiktok.com/@%22%3E%3Cb/video/${ID2}`, `https://www.tiktok.com/@/video/${ID2}`],
  ["https://www.youtube.com/watch?v=wqjLavoiQRI", null]];
const t1 = CASES.map(([u], i) => ({ kind: "t1", data: { name: "t1_c" + i, id: "c" + i, author: "a" + i, body: u, body_html: `<div class="md"><p><a href="${u}">link ${i}</a></p></div>`, score: 1, ups: 1, created_utc: now - 3600, link_id: post.name, parent_id: post.name, depth: 0, replies: "", permalink: post.permalink + "c" + i + "/", subreddit: "test", likes: null } }));
const list = (children) => ({ kind: "Listing", data: { after: null, before: null, children } });
const json = (route, body) => route.fulfill({ status: 200, contentType: "application/json; charset=UTF-8", body: JSON.stringify(body) });
let answered = 0;
await ctx.route((u) => /(^|\.)(reddit\.com|redd\.it|redditstatic\.com|redditmedia\.com)$/.test(u.hostname), (route) => {
  answered++;
  const q = route.request(), p = new URL(q.url()).pathname;
  if (q.resourceType() === "document") return route.fulfill({ status: 200, contentType: "text/html; charset=UTF-8", body: "<!doctype html><html><head><title>test</title></head><body><shreddit-app></shreddit-app></body></html>" });
  if (p === "/api/me.json") return json(route, { kind: "t2", data: { name: "orr_test_user", modhash: "mh_test", link_karma: 1, comment_karma: 1, inbox_count: 0 } });
  if (/\/comments\/ttok1.*\.json$/.test(p)) return json(route, [list([{ kind: "t3", data: post }]), list(t1)]);
  if (/^\/r\/test\/(new\/|hot\/)?\.json$/.test(p)) return json(route, list([{ kind: "t3", data: post }]));
  if (/\/about\.json$/.test(p)) return json(route, { kind: "t5", data: { display_name: "test", name: "t5_x", title: "test", subscribers: 1 } });
  return route.fulfill({ status: 404, contentType: "application/json", body: "{}" });
});
const page = ctx.pages()[0] || (await ctx.newPage());
const errors = []; page.on("pageerror", (e) => { if (!/tiktok|youtube/.test(String(e.stack || ""))) errors.push(String(e.message).slice(0, 160)); });
const open = async (u, sel) => { await page.goto(u, { waitUntil: "domcontentloaded" }).catch(() => {}); await page.waitForSelector(sel, { timeout: 25000 }).catch(() => {}); await page.waitForTimeout(2500); };
const under = (sel) => page.evaluate((sel) => Array.from(document.querySelectorAll(sel), (w) => { const f = w.querySelectorAll("iframe.orr-embed"), a = w.querySelectorAll("a.orr-embed-open"), r = (x) => x.getBoundingClientRect();
  return { frames: f.length, src: f[0] && f[0].getAttribute("src"), links: a.length, href: a[0] && a[0].href, text: a[0] && a[0].textContent, target: a[0] && a[0].target, rel: a[0] && a[0].rel, below: !!(f[0] && a[0]) && r(a[0]).top >= r(f[0]).bottom && r(a[0]).height > 5 && r(a[0]).top - r(f[0]).bottom < 20 }; }), sel);

// 1.
await open(R + post.permalink, "html.orr-rebuilt .commentarea .comment");
for (let i = 0; i < CASES.length; i++) {
  const [u, want] = CASES[i], w = await under(`.commentarea .comment[id*="c${i}"] > .entry .orr-inline-media`), x = w[0] || {};
  ok(w.length === 1 && x.frames === 1 && (want ? x.links === 1 && x.href === want && x.below && x.target === "_blank" && /noopener/.test(x.rel) && /^open on TikTok/.test(x.text) : x.links === 0), `1. ${u}: ${w.length} preview, ${want ? `"${x.text}" under it → ${x.href}` : `no TikTok link (${x.links})`}`);
}
await page.screenshot({ path: path.join(outDir, "thread.png") }).catch(() => {});
// 2.
await open(R + "/r/test/", "html.orr-rebuilt #siteTable .thing.link");
const btn = "#siteTable .thing.link .expando-button", EXP = "#siteTable .thing.link .expando";
await page.click(btn); await page.waitForTimeout(4000);
const a1 = (await under(EXP))[0] || {}; await page.screenshot({ path: path.join(outDir, "listing.png") }).catch(() => {});
await page.click(btn); await page.waitForTimeout(500); await page.click(btn); await page.waitForTimeout(2000);
const a2 = (await under(EXP))[0] || {};
ok([a1, a2].every((x) => x.frames === 1 && x.links === 1 && x.below && x.href === CASES[0][1]), `2. a post's preview: ${a1.frames} frame, "${a1.text}" under it → ${a1.href}; closed and opened again: ${a2.frames} frame, ${a2.links} link`);
// 3.
const [tab] = await Promise.all([ctx.waitForEvent("page", { timeout: 15000 }).catch(() => null), page.click(EXP + " a.orr-embed-open")]);
if (tab) await tab.waitForLoadState("domcontentloaded", { timeout: 20000 }).catch(() => {});
const got = tab ? tab.url() : "no new tab";
ok(got.startsWith(CASES[0][1]) && page.url() === R + "/r/test/", `3. clicked: a new tab at ${got.split("?")[0]}, the listing still open (${page.url()})`);
ok(!errors.length, "no page errors " + JSON.stringify(errors.slice(0, 3)));
console.log(`(${answered} requests to Reddit answered here)`, fails ? `\n${fails} FAILED` : "\nALL PASS");
await ctx.close(); fs.rmSync(profile, { recursive: true, force: true }); process.exit(fails ? 1 : 0);
