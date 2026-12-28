// A long thread loads to its end by itself (2026-12-28: "i can't load all the comments" in a big r/AskReddit thread).
// Logged out (and in), on a made-up thread: the page's requests to Reddit are answered here, so nothing is asked of Reddit.
// 100 top-level comments in four batches (as Reddit sends them), each with 3 replies behind a "more replies" partial.
// Reddit's allowance is simulated as its x-ratelimit-* headers tell it: each request costs 2, and once it's spent
// everything is refused (429) until it's refilled.
//  1. The allowance runs low partway: automatic loading pauses (keeping the rest for pages and clicks), says until
//     when, and goes on by itself once it's refilled. Reading down without a click reaches the last comment.
//  2. The allowance is spent (429): the same.
//  3. Logged in (a made-up account), where the comments come from the old site's API: the same.
//   node long-thread-check.mjs <ext-dir> <out-dir>     (CHROMIUM=1: Chromium; PART=low: 1, PART=spent: 2, PART=in: 3)
//   Exits non-zero on failure.
import "./hidden-display.mjs"; // keep browser windows off the desktop (Wayland)
import { firefox, chromium } from "playwright";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const [extDir, outDir] = process.argv.slice(2), CHROMIUM = process.env.CHROMIUM === "1", R = "https://www.reddit.com", PART = process.env.PART || "all";
fs.mkdirSync(outDir, { recursive: true });
const PORT = 6000 + Math.floor(Math.random() * 1000), profile = fs.mkdtempSync(path.join(os.tmpdir(), "orr-long-"));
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

const TOP = 100, BATCH = 25, REPLIES = 3, THREAD = "/r/test/comments/long1/a_long_thread/", now = Date.now();
const comment = (id, depth, parent, inner) => `<shreddit-comment thingid="t1_${id}" depth="${depth}"${parent ? ` parentid="t1_${parent}"` : ""} author="someone" score="3" created="${new Date(now - 3600e3).toISOString()}" permalink="${THREAD}${id}/"><div slot="comment"><p>Comment ${id}. ${"Some words to read. ".repeat(8)}</p></div>${inner || ""}</shreddit-comment>`;
// (as Reddit sends it: the count is only in the element's number attribute)
const replyStub = (id) => `<faceplate-partial class="more-comments-partial" loading="action" src="/svc/shreddit/more-comments/test/t3_long1?sort=CONFIDENCE&amp;startingDepth=1&amp;of=${id}" method="post" slot="children"><input type="hidden" name="cursor" value="r-${id}"><button type="button"><faceplate-number number="${REPLIES}"></faceplate-number> more replies</button></faceplate-partial>`;
const batch = (from) => { let h = ""; for (let i = from; i < Math.min(TOP, from + BATCH); i++) h += comment("top" + i, 0, "", replyStub("top" + i));
  const next = from + BATCH; return h + (next < TOP ? `<faceplate-partial class="top-level" id="top-level-more-comments-partial" loading="lazy" src="/svc/shreddit/more-comments/test/t3_long1?top-level=1&amp;comments-remaining=${TOP - next}&amp;commentPositionOffset=${next}" method="post"><input type="hidden" name="cursor" value="t-${next}"></faceplate-partial>` : ""); };
const threadHtml = () => `<!doctype html><html><head><title>test</title></head><body><shreddit-app><shreddit-post id="t3_long1" post-type="text" post-title="A long thread" author="someone" permalink="${THREAD}" subreddit-prefixed-name="r/test" score="5" comment-count="${TOP * (1 + REPLIES)}" created-timestamp="${new Date(now - 7200e3).toISOString()}"></shreddit-post><shreddit-comment-tree-stats total-comments="${TOP * (1 + REPLIES)}" sort="CONFIDENCE"></shreddit-comment-tree-stats><shreddit-comment-tree>${batch(0)}</shreddit-comment-tree></shreddit-app></body></html>`;
// the allowance: `left` of `full`, refilled `reset` seconds after the first request that used it
const sim = { left: 0, full: 0, reset: 0, until: 0, loads: 0, refused: 0, log: [] };
const spend = () => { if (sim.until && Date.now() >= sim.until) { sim.left = sim.full; sim.until = 0; } if (!sim.until) sim.until = Date.now() + sim.reset * 1000;
  const ok = sim.left >= 2; if (ok) sim.left -= 2; return { ok, headers: { "x-ratelimit-remaining": String(sim.left), "x-ratelimit-used": "2", "x-ratelimit-reset": String(Math.ceil((sim.until - Date.now()) / 1000)), ...(ok ? {} : { "retry-after": "0" }) } }; };
await ctx.route((u) => /(^|\.)(reddit\.com|redd\.it|redditstatic\.com|redditmedia\.com)$/.test(u.hostname), async (route) => {
  const q = route.request(), u = new URL(q.url()), p = u.pathname, html = (body, status = 200, headers = {}) => route.fulfill({ status, contentType: "text/html; charset=UTF-8", headers, body });
  if (sim.login && /\.json$|^\/api\//.test(p)) { // (the old site: 100 a minute, 8 of them left until the refill)
    const left = Date.now() < sim.until ? 8 : 99, json = (o) => route.fulfill({ status: 200, contentType: "application/json", headers: { "x-ratelimit-remaining": String(left), "x-ratelimit-used": "1", "x-ratelimit-reset": String(Math.max(1, Math.ceil((sim.until - Date.now()) / 1000))) }, body: JSON.stringify(o) });
    const t1 = (i) => ({ kind: "t1", data: { name: "t1_top" + i, id: "top" + i, parent_id: "t3_long1", link_id: "t3_long1", author: "someone", score: 3, created_utc: now / 1000 - 3600, permalink: THREAD + "top" + i + "/", body_html: `<div class="md"><p>Comment ${i}. ${"Some words to read. ".repeat(8)}</p></div>`, subreddit: "test", replies: "" } });
    if (/\/me\.json$/.test(p)) return json({ kind: "t2", data: { name: "orr_test_user", link_karma: 1, comment_karma: 2, modhash: "x", created_utc: 1.6e9 } });
    if (/morechildren/.test(p)) { sim.loads++; return json({ json: { errors: [], data: { things: (u.searchParams.get("children") || new URLSearchParams(q.postData() || "").get("children") || "").split(",").map((id) => t1(+id.slice(3))) } } }); }
    if (p.startsWith(THREAD)) return json([{ kind: "Listing", data: { children: [{ kind: "t3", data: { name: "t3_long1", id: "long1", title: "A long thread", author: "someone", subreddit: "test", permalink: THREAD, url: R + THREAD, is_self: true, domain: "self.test", score: 5, num_comments: TOP, created_utc: now / 1000 - 7200 } }] } },
      { kind: "Listing", data: { children: [...Array.from({ length: BATCH }, (_, i) => t1(i)), { kind: "more", data: { count: TOP - BATCH, id: "m", name: "t1_m", parent_id: "t3_long1", depth: 0, children: Array.from({ length: TOP - BATCH }, (_, i) => "top" + (BATCH + i)) } }] } }]);
    return json({});
  }
  if (/\.json$|^\/api\//.test(p)) return html("<body>blocked</body>", 403); // (logged out: Reddit's network block)
  if (p === THREAD && q.resourceType() === "document") return html("<!doctype html><html><head><title>test</title></head><body><shreddit-app></shreddit-app></body></html>");
  if (p === THREAD) { const s = spend(); return s.ok ? html(threadHtml(), 200, s.headers) : html("", 429, s.headers); }
  if (/\/more-comments\//.test(p)) {
    const s = spend(); if (!s.ok) { sim.refused++; return html("Too Many Requests", 429, s.headers); }
    sim.loads++; const c = new URLSearchParams(q.postData() || "").get("cursor") || "", id = c.slice(2); await new Promise((r) => setTimeout(r, 60));
    return html(c[0] === "t" ? batch(+id) : Array.from({ length: REPLIES }, (_, i) => comment(`${id}r${i}`, 1, id)).join(""), 200, s.headers);
  }
  return html("", 404);
});
const page = ctx.pages()[0] || (await ctx.newPage()); await page.setViewportSize({ width: 1400, height: 900 });
const errors = []; page.on("pageerror", (e) => errors.push(String(e.message).slice(0, 160)));
const state = () => page.evaluate(() => { const q = (s) => Array.from(document.querySelectorAll(s)), top = document.querySelector(".commentarea > .nestedlisting > .morecomments a.orr-more, .commentarea .nestedlisting > .morecomments a.orr-more");
  return { tops: q(".commentarea .thing.comment").filter((c) => !c.parentElement.closest(".thing.comment")).length, all: q(".commentarea .thing.comment").length, mores: q("a.orr-more").length, topStub: top ? top.textContent : null, texts: [...new Set(q("a.orr-more").map((a) => a.textContent))].slice(0, 6), end: scrollY + innerHeight >= document.documentElement.scrollHeight - 5 }; });
// reads down a little at a time, never clicking, till the last top-level comment is there or `max` seconds pass
async function read(max, shot) { const t0 = Date.now(); let s, said = new Set(), stillSince = 0; await page.mouse.move(400, 500);
  for (;;) { s = await state(); s.texts.concat(s.topStub || []).forEach((t) => { if (/pause|limit/i.test(t)) said.add(t.replace(/\d+/g, "N")); });
    if (s.tops >= TOP && s.end && !s.topStub) break; if (Date.now() - t0 > max * 1000) break;
    if (!s.end) await page.mouse.wheel(0, 420); else if (!stillSince) { stillSince = Date.now(); await page.screenshot({ path: path.join(outDir, shot + "-waiting.png") }); }
    await page.waitForTimeout(220); }
  await page.screenshot({ path: path.join(outDir, shot + "-end.png") }); return { ...s, sec: Math.round((Date.now() - t0) / 1000), said: [...said] }; }
const open = async (left, full, reset) => { Object.assign(sim, { left, full, reset, until: 0, loads: 0, refused: 0 }); await page.goto("about:blank"); await page.goto(R + THREAD, { waitUntil: "domcontentloaded" }).catch(() => {}); await page.waitForSelector("html.orr-rebuilt .commentarea .thing.comment", { timeout: 20000 }).catch(() => {}); };

if (PART === "low" || PART === "all") {
  await open(22, 275, 14); const s0 = await state(); console.log("  opened:", JSON.stringify(s0));
  ok(s0.texts.some((t) => /^load more comments \(3 replies\)/.test(t)), `a "load more" link inside a thread says how many replies it holds (${s0.texts.join(" | ")})`);
  const s = await read(40, "low"); console.log("  read down:", JSON.stringify(s), "loads", sim.loads, "refused", sim.refused);
  ok(s.tops === TOP && !s.topStub, `1. allowance low partway: all ${TOP} top-level comments came without a click (${s.tops}; link left: ${s.topStub}; ${s.sec} s)`);
  ok(s.said.some((t) => /paused, Reddit limits how fast they load: goes on by itself by N/.test(t)), `1. …meanwhile the link said it was paused, and until when (${s.said.join(" | ")})`);
  ok(sim.refused === 0, `1. …and nothing was asked that Reddit refused (${sim.refused})`);
}
if (PART === "spent" || PART === "all") {
  await open(275, 275, 600); await page.waitForTimeout(1500); Object.assign(sim, { left: 0, until: Date.now() + 14000 }); // (spent elsewhere meanwhile, e.g. in other tabs)
  const s = await read(45, "spent"); console.log("  read down:", JSON.stringify(s), "loads", sim.loads, "refused", sim.refused);
  ok(s.tops === TOP && !s.topStub && s.sec < 40, `2. allowance spent: all ${TOP} top-level comments came without a click (${s.tops}; link left: ${s.topStub}; ${s.sec} s)`);
  ok(sim.refused <= 4, `2. …with few refused requests (${sim.refused})`);
}
if (PART === "in" || PART === "all") {
  sim.login = true; Object.assign(sim, { until: Date.now() + 16000, loads: 0, refused: 0 }); await page.goto("about:blank"); await page.goto(R + THREAD, { waitUntil: "domcontentloaded" }).catch(() => {}); await page.waitForSelector("html.orr-rebuilt .commentarea .thing.comment", { timeout: 20000 }).catch(() => {});
  const s = await read(40, "in"); console.log("  read down:", JSON.stringify(s), "loads", sim.loads);
  ok(s.tops === TOP && !s.topStub && s.said.some((t) => /paused/.test(t)), `3. logged in, allowance low: paused, then all ${TOP} came without a click (${s.tops}; link left: ${s.topStub}; ${s.sec} s; ${s.said.join(" | ")})`);
}
ok(!errors.length, "no page errors " + JSON.stringify(errors.slice(0, 3)));
console.log(fails ? `\n${fails} FAILED` : "\nALL PASS");
await ctx.close(); fs.rmSync(profile, { recursive: true, force: true }); process.exit(fails ? 1 : 0);
