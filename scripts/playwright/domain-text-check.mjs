// A post's (domain) is plain text (2026-12-28): Reddit no longer has the /domain/<site>/ page old reddit linked
// it to. The add-on itself, on made-up Reddit pages: the page's requests to Reddit are answered here (a fake
// login), so nothing is asked of Reddit.
//  A listing, a thread and a search: each post shows its (domain) in grey, no link to /domain/ is on the page, and
//  clicking the domain goes nowhere. A long one is cut to 19em as old reddit cut its link, whole on hover; markup
//  in one stays text; a post without one has no "()". Night mode: still readable grey.
//   node domain-text-check.mjs <ext-dir> <out-dir>     (CHROMIUM=1: Chromium)  Exits non-zero on failure.
import "./hidden-display.mjs"; // keep browser windows off the desktop (Wayland)
import { firefox, chromium } from "playwright";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const [extDir, outDir] = process.argv.slice(2), CHROMIUM = process.env.CHROMIUM === "1", R = "https://www.reddit.com";
fs.mkdirSync(outDir, { recursive: true });
const PORT = 6000 + Math.floor(Math.random() * 1000), profile = fs.mkdtempSync(path.join(os.tmpdir(), "orr-dom-"));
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

const now = Math.floor(Date.now() / 1000), LONG = "a-really-long-subdomain-name-for-this-check.some-other-long-name.example-hosting.co.uk";
const DOMAINS = ["youtube.com", "self.test", LONG, '"><img src=x onerror=window.orrBad=1>', ""];
const posts = DOMAINS.map((domain, i) => ({ name: "t3_dom" + i, id: "dom" + i, title: "Post number " + i, author: "someone", subreddit: "test", subreddit_name_prefixed: "r/test", subreddit_id: "t5_x", score: 5, ups: 5, upvote_ratio: 1, num_comments: 1,
  created_utc: now - 7200, permalink: `/r/test/comments/dom${i}/post_number_${i}/`, url: i === 1 ? `https://www.reddit.com/r/test/comments/dom1/post_number_1/` : "https://example.com/page" + i, domain, is_self: i === 1, selftext: "", selftext_html: null, thumbnail: "default", over_18: false, spoiler: false, stickied: false, likes: null, saved: false, hidden: false }));
const list = (children) => ({ kind: "Listing", data: { after: null, before: null, children } }), t3 = (d) => ({ kind: "t3", data: d });
const json = (route, body) => route.fulfill({ status: 200, contentType: "application/json; charset=UTF-8", body: JSON.stringify(body) });
const asked = [];
await ctx.route((u) => /(^|\.)(reddit\.com|redd\.it|redditstatic\.com|redditmedia\.com|example\.com)$/.test(u.hostname), (route) => {
  const q = route.request(), p = new URL(q.url()).pathname; asked.push(p);
  if (q.resourceType() === "document") return route.fulfill({ status: 200, contentType: "text/html; charset=UTF-8", body: "<!doctype html><html><head><title>test</title></head><body><shreddit-app></shreddit-app></body></html>" });
  if (p === "/api/me.json") return json(route, { kind: "t2", data: { name: "orr_test_user", modhash: "mh_test", link_karma: 1, comment_karma: 1, inbox_count: 0 } });
  if (/\/comments\/dom2.*\.json$/.test(p)) return json(route, [list([t3(posts[2])]), list([])]);
  if (/^\/r\/test\/(new\/|hot\/)?\.json$/.test(p) || /\/search\/?\.json$/.test(p)) return json(route, list(posts.map(t3)));
  if (/\/about\.json$/.test(p)) return json(route, { kind: "t5", data: { display_name: "test", name: "t5_x", title: "test", subscribers: 1 } });
  return route.fulfill({ status: 404, contentType: "application/json", body: "{}" });
});
const page = ctx.pages()[0] || (await ctx.newPage());
const errors = []; page.on("pageerror", (e) => errors.push(String(e.message).slice(0, 160)));
const look = () => page.evaluate(() => ({ url: location.pathname, bad: !!window.orrBad, links: document.querySelectorAll('a[href*="/domain/"]').length, things: Array.from(document.querySelectorAll(".thing.link"), (t) => {
  const d = t.querySelector(".title .domain"), s = d && d.querySelector("span"), c = s && getComputedStyle(s);
  return { text: d ? d.textContent : null, a: d ? d.querySelectorAll("a,img").length : 0, color: c && c.color, w: s ? Math.round(s.getBoundingClientRect().width) : 0, max: c ? Math.round(parseFloat(c.fontSize) * 19) : 0, cut: !!s && s.scrollWidth > s.clientWidth + 1 }; }) }));
const right = (t, want) => (want ? t.text === `(${want})` && !t.a && t.w > 10 && t.w <= t.max + 1 && t.cut === (want === LONG) : t.text === null);
for (const [name, url, want] of [["listing", "/r/test/", DOMAINS], ["thread", posts[2].permalink, [LONG]], ["search", "/search/?q=post", DOMAINS]]) {
  await page.mouse.move(700, 850); // (off the posts: a pointer left on a domain shows it whole)
  await page.goto(R + url, { waitUntil: "domcontentloaded" }).catch(() => {});
  await page.waitForSelector("html.orr-rebuilt .thing.link", { timeout: 25000 }).catch(() => {}); await page.waitForTimeout(1200);
  const r = await look();
  ok(r.things.length === want.length && r.things.every((t, i) => right(t, want[i])), `${name}: ${r.things.length} of ${want.length} posts, their domains plain text: ${JSON.stringify(r.things.map((t) => [t.text, t.w, t.cut]))}`);
  ok(r.links === 0 && !r.bad, `${name}: ${r.links} links to /domain/ on the page`);
  await page.screenshot({ path: path.join(outDir, name + ".png") }).catch(() => {});
  if (name !== "listing") continue;
  const long = page.locator(".thing.link").nth(2).locator(".title .domain > span"); await long.hover();
  const h = (await look()).things[2]; ok(!h.cut && h.w > h.max, `hovered: the long one whole (${h.w}px, cut at ${h.max}px before)`);
  await page.locator(".thing.link").nth(0).locator(".title .domain > span").click(); await page.waitForTimeout(800);
  ok(page.url() === R + url && !asked.some((p) => /^\/domain/.test(p)), `clicked: still at ${page.url()}, nothing asked of /domain/`);
  const night = await page.evaluate(() => { const e = document.documentElement, had = e.classList.contains("orr-night"), c = () => getComputedStyle(document.querySelector(".title .domain > span")).color, o = []; for (const n of [false, true]) { e.classList.toggle("orr-night", n); o.push(c()); } e.classList.toggle("orr-night", had); return o; });
  ok(night[0] === "rgb(136, 136, 136)" && night[1] === "rgb(129, 131, 132)", `its colour by day and by night: ${night.join(" / ")}`);
}
ok(!errors.length, "no page errors " + JSON.stringify(errors.slice(0, 3)));
console.log(`(${asked.length} requests answered here)`, fails ? `\n${fails} FAILED` : "\nALL PASS");
await ctx.close(); fs.rmSync(profile, { recursive: true, force: true }); process.exit(fails ? 1 : 0);
