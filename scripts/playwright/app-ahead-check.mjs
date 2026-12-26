// App posts (Reddit's interactive apps, Devvit: r/AlignmentChartFills' charts) are started before their preview
// is opened, so it shows at once (2026-12-25: "when i open up a preview it doesn't instantly load"). Logged out,
// on made-up Reddit pages: the pages' requests to Reddit are answered here, so nothing is asked of Reddit. Stand-ins
// for Reddit's code: a faceplate-loader that comes alive BOOT ms after the page, whose loading takes CODE ms, then
// defines devvit2-surface, which puts the app's frame in its shadow root when connected (as Reddit's does, whatever
// its size); the frame's page, on a made-up *.devvit.net, takes APP ms.
//  1. Closed, each app post on screen is started, a few at a time, hidden: nothing on the page moves or grows,
//     and nothing hidden can be clicked or keeps the focus. Text posts are left alone.
//  2. Opened, its app is already there, in place, and it's the same frame (not loaded again).
//  3. Pointing at a post further down starts it. Posts never seen aren't started; no more than 12 run hidden.
//  4. Opened before Reddit's code is there, it still starts (no "didn't start here" note while closed).
//  5. If Reddit's code never comes, opening shows the "Open it on Reddit" note, as before.
//   node app-ahead-check.mjs <ext-dir> <out-dir>     (CHROMIUM=1: Chromium; PART=main: 1-3, PART=late: 4-5)
//   Exits non-zero on failure.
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


const BOOT = 1500, CODE = 1200, APP = 1500, N = 40, now = Math.floor(Date.now() / 1000), sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isApp = (i) => i % 5 !== 3; // (every fifth is a text post)
const post = (i) => `<shreddit-post id="t3_app${i}" post-type="${isApp(i) ? "customPost" : "text"}" post-title="${isApp(i) ? "Chart" : "Text"} ${i}" author="someone" permalink="/r/test/comments/app${i}/x/" subreddit-prefixed-name="r/test" score="5" comment-count="3" created-timestamp="${new Date((now - 60 * i) * 1000).toISOString()}" content-href="${R}/r/test/comments/app${i}/x/" view-context="SubredditFeed">` +
  (isApp(i) ? `<div slot="post-media-container"><faceplate-loader name="Devvit2CustomPostFeature_Test" src="concat:x" loading="eager" data-prefix="en-US/"></faceplate-loader><devvit2-custom-post><devvit2-surface slot="surface" data-post-click-location="devvit-surface" init='{"entrypointUrl":"https://chart-test-webview.devvit.net/chart.html?i=${i}"}' style="--devvit2-surface-height-post-style: 512px; --devvit2-surface-background-color-post-style: #00000000;"></devvit2-surface></devvit2-custom-post></div>`
    : `<div id="t3_app${i}-post-rtjson-content"><p>Just text ${i}.</p></div>`) + `</shreddit-post>`;
// Reddit's code, in the page: nothing for BOOT ms; then the loader; CODE ms after one is on the page, the app element
const code = (boot) => `<script>setTimeout(() => { customElements.define("faceplate-loader", class extends HTMLElement { connectedCallback() { if (window.__l) return; window.__l = 1; setTimeout(() => {
  customElements.define("devvit2-custom-post", class extends HTMLElement {});
  customElements.define("devvit2-surface", class extends HTMLElement { connectedCallback() { if (this.shadowRoot) return; const s = this.attachShadow({ mode: "open" }); s.innerHTML = "<style>:host{display:block;height:var(--devvit2-surface-height);overflow:hidden}iframe{width:100%;height:100%;border:0}</style>"; const f = document.createElement("iframe"); f.src = JSON.parse(this.getAttribute("init")).entrypointUrl; s.appendChild(f); } });
}, ${CODE}); } }); }, ${boot});</script>`;
let boot = BOOT, frames = [], svc = 0;
await ctx.route((u) => /(^|\.)devvit\.net$/.test(u.hostname), async (route) => { const i = +new URL(route.request().url()).searchParams.get("i"); frames.push({ i, t: Date.now() }); await sleep(APP); await route.fulfill({ status: 200, contentType: "text/html", body: `<body style="margin:0;background:#dfe"><h1>CHART ${i}</h1><button autofocus onclick="this.textContent='clicked'">pick</button><script>document.querySelector("button").focus()</script></body>` }).catch(() => {}); });
await ctx.route((u) => /(^|\.)(reddit\.com|redd\.it|redditstatic\.com|redditmedia\.com)$/.test(u.hostname), (route) => {
  const q = route.request(), u = new URL(q.url()), p = u.pathname, html = (body, status = 200) => route.fulfill({ status, contentType: "text/html; charset=UTF-8", body });
  if (q.resourceType() === "document") return html(`<!doctype html><html><head><title>test</title>${boot < 0 ? "" : code(boot)}</head><body><shreddit-app></shreddit-app></body></html>`);
  if (/\.json$/.test(p)) return html("<body>blocked</body>", 403); // (logged out: Reddit's network block)
  if (/community-more-posts/.test(p)) { svc++; return html(u.searchParams.get("after") ? "" : Array.from({ length: N }, (_, i) => post(i)).join("")); }
  return html("", 404);
});
const page = ctx.pages()[0] || (await ctx.newPage()); await page.setViewportSize({ width: 1400, height: 900 });
const errors = []; page.on("pageerror", (e) => errors.push(String(e.message).slice(0, 160))); page.on("console", (m) => { if (/Classic Layout/.test(m.text())) console.log("  console:", m.text().slice(0, 160)); });
const load = async (b) => { boot = b; frames = []; await page.goto("about:blank"); await page.goto(R + "/r/test/", { waitUntil: "domcontentloaded" }).catch(() => {}); await page.waitForSelector("html.orr-rebuilt #siteTable .thing.link", { timeout: 20000 }).catch(() => {}); };
const row = (i) => `#thing_t3_app${i}`;
// what's in a post's preview: its frame (in the element's shadow root), where, whether seen
const look = (i) => page.evaluate((sel) => { const t = document.querySelector(sel), x = t.querySelector(".expando"), s = t.querySelector("devvit2-surface"), f = s && s.shadowRoot && s.shadowRoot.querySelector("iframe"), r = f && f.getBoundingClientRect(), n = t.querySelector(".orr-app-note"), b = t.querySelector(".expando-button").getBoundingClientRect();
  return { frame: !!f, vis: f ? getComputedStyle(f).visibility : null, w: r ? Math.round(r.width) : 0, h: r ? Math.round(r.height) : 0, below: !!r && r.top >= b.bottom - 5, note: n ? !n.hidden && getComputedStyle(n).display !== "none" : null, open: x.style.display !== "none" }; }, row(i));
const shown = async (i) => { const f = page.frames().find((x) => x.url().includes("devvit.net") && x.url().endsWith("i=" + i)); return !!f && /CHART/.test(await f.evaluate(() => document.body ? document.body.innerText : "").catch(() => "")); };
const openTimed = async (i) => { await page.click(row(i) + " .expando-button"); const t0 = Date.now(); for (;;) { const l = await look(i); if (l.frame && l.vis === "visible" && await shown(i)) return { ms: Date.now() - t0, ...l }; if (Date.now() - t0 > 9000) return { ms: null, ...l }; await sleep(40); } };

const PART = process.env.PART || "all";
const ahead = () => page.evaluate(() => Array.from(document.querySelectorAll(".expando.orr-app-ahead"), (x) => +x.closest(".thing").id.replace(/\D+/g, "").replace(/^3/, "")));
const geom = () => page.evaluate(() => JSON.stringify({ h: document.documentElement.scrollHeight, w: document.documentElement.scrollWidth, y: Array.from(document.querySelectorAll("#siteTable .thing.link"), (t) => Math.round(t.getBoundingClientRect().top + scrollY)) }));
const onScreen = () => page.evaluate(() => Array.from(document.querySelectorAll("#siteTable .thing.link")).filter((t) => { const r = t.getBoundingClientRect(); return r.top < innerHeight && r.bottom > 0; }).length);
if (PART !== "late") {
  await load(BOOT); const g0 = await geom(), t0 = Date.now(); let most = 0;
  const box = page.locator("#search input[name=q], #searchexpando input[type=text], .side input[type=text]").first(); await box.click(); // (someone typing meanwhile; the made-up app takes the focus as it loads)
  const text = "a search typed while charts are starting up"; const typing = (async () => { for (const c of text) { await page.keyboard.type(c); await sleep(170); } })();
  while (Date.now() - t0 < 14000) { const started = frames.length; const live = frames.filter((f) => Date.now() - f.t < APP - 100).length; most = Math.max(most, live); if (started >= 12) break; await sleep(100); }
  await typing; await page.waitForTimeout(APP + 800);
  const a = await ahead(), vis = await onScreen(), l0 = await look(0), before = [...new Set(frames.map((f) => f.i))];
  ok(a.length >= 5 && a.length <= 12 && before.every(isApp) && most <= 3 && before.length === frames.length, `1. closed, ${a.length} app posts were started (${vis} posts on screen), at most ${most} loading at once; no text post, none twice`);
  ok(l0.vis === "hidden" && !l0.open && l0.h === 512 && await geom() === g0, `1. they're hidden at full size (${l0.w}×${l0.h}) and nothing on the page moved or grew`);
  const focus = await page.evaluate(() => { const el = document.elementFromPoint(300, 300); return { tag: document.activeElement.tagName, value: document.activeElement.value, hit: !!el.closest(".orr-app-ahead") }; });
  ok(focus.tag === "INPUT" && focus.value === text && !focus.hit, `1. typing in the search box meanwhile: all of it arrived ("${focus.value}"), the box still has the focus; nothing hidden can be clicked`);
  await page.evaluate(() => document.activeElement.blur());
  await page.screenshot({ path: path.join(outDir, "closed.png") });
  // 2.
  const first = before[0], n0 = frames.length, o = await openTimed(first); await page.waitForTimeout(700);
  ok(o.ms !== null && o.ms < 300 && o.below && o.w === l0.w && o.h === 512 && frames.filter((f) => f.i === first).length === 1, `2. opened: the chart was there in ${o.ms} ms, under its post at the size it was started at (${o.w}×${o.h}), its page loaded once`);
  const fr = page.frames().find((x) => x.url().endsWith("i=" + first)); await fr.click("button").catch(() => {}); ok(await fr.evaluate(() => document.querySelector("button").textContent) === "clicked", "2. …and it answers a click");
  await page.screenshot({ path: path.join(outDir, "open.png") });
  await page.click(row(first) + " .expando-button"); const o2 = await openTimed(first);
  ok(o2.ms !== null && o2.ms < 300 && frames.filter((f) => f.i === first).length === 1, `2. closed and opened again: there in ${o2.ms} ms, not loaded again`);
  await page.click(row(first) + " .expando-button");
  // 3.
  const never = [36, 37]; ok(never.every((i) => !frames.some((f) => f.i === i)), "3. posts far down the page weren't started");
  await page.evaluate((s) => document.querySelector(s).scrollIntoView({ block: "center" }), row(37)); const tp = Date.now(); await page.hover(row(37) + " a.title"); while (!frames.some((f) => f.i === 37) && Date.now() - tp < 3000) await sleep(20);
  const hv = frames.find((f) => f.i === 37); ok(hv && hv.t - tp < 400, `3. pointing at one starts it (${hv ? hv.t - tp : "never"} ms)`);
  await page.waitForTimeout(9000); const a3 = await ahead(); ok(a3.length <= 12 && a3.includes(37), `3. after scrolling down, ${a3.length} run hidden (12 at most)`);
}
if (PART !== "main") {
  // 4. opened at once, before Reddit's code is there
  await load(3000); await page.waitForTimeout(300); const o = await openTimed(0);
  ok(o.ms !== null && o.note === false, `4. opened before Reddit's code was there: started once it was (${o.ms} ms), no note`);
  // 5. Reddit's code never comes
  await load(-1); await page.waitForTimeout(6000); const c = await look(1); await page.click(row(1) + " .expando-button"); await page.waitForTimeout(5500); const n = await look(1);
  ok(!c.note && n.note === true, `5. Reddit's code never came: the "Open it on Reddit" note shows a few seconds after opening (${n.note})`);
  await page.waitForTimeout(6000); const c2 = await look(2); await page.click(row(2) + " .expando-button"); await page.waitForTimeout(5500); const n2 = await look(2);
  ok(!c2.note && n2.note === true, `5. …and for one opened after the add-on had given up starting it (${n2.note})`);
}
ok(!errors.length, "no page errors " + JSON.stringify(errors.slice(0, 3)));
console.log(fails ? `\n${fails} FAILED` : "\nALL PASS");
await ctx.close(); fs.rmSync(profile, { recursive: true, force: true }); process.exit(fails ? 1 : 0);
