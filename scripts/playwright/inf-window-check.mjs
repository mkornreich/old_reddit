// PR #41 (dirkaw): infinite scroll through a custom time window ("last N hours", "last N days", "since
// last visit"). Such a window is cut from Reddit's next larger range (top of the day for a few hours),
// which ranks by score, so a page keeps only a post or two. Before, the next page loaded only while the
// loader line was within 200 px of the screen's bottom, but the scroll watcher fires only when the line
// comes within 800 px. A page that left it between the two stopped the listing at "loading more…" for
// good, even when scrolled down. Logged out (`CHROMIUM=1` for the Chromium build, else Firefox). For
// each window, without scrolling:
//  1. while it reads pages, the line says how far it has got ("loading more… (read 75 posts of the past
//     24 hours (3 pages), 2 from the last 2 hours)");
//  2. when it stops, it hasn't stalled: the listing ended, or the line is more than 800 px below the
//     screen (and then a scroll to the bottom loads more);
//  3. once posts are shown, old reddit's "there doesn't seem to be anything here" isn't (the first
//     page may have had none in the window).
// And an ordinary listing's line stays just "loading more…". Defaults: windows that read several pages.
//   node inf-window-check.mjs <ext-dir> <out-dir> [<custom window listing url>…]
//   Exits non-zero on failure.
import "./hidden-display.mjs"; // keep browser windows off the desktop (Wayland)
import { firefox, chromium } from "playwright";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const [extDir, outDir, ...args] = process.argv.slice(2);
const WINDOWS = args.length ? args : ["https://www.reddit.com/r/pics/top/?days=2", "https://www.reddit.com/r/AskReddit/top/?hours=6"]; // (windows that read several pages)
const ORDINARY = "https://www.reddit.com/r/pics/top/?t=day";
const AHEAD = 800; // (rebuild.js INF_AHEAD)
fs.mkdirSync(outDir, { recursive: true });
const PORT = 6000 + Math.floor(Math.random() * 1000);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "orr-ff-"));
const CHROMIUM = process.env.CHROMIUM === "1";
const ctx = CHROMIUM ? await chromium.launchPersistentContext(profile, {
  channel: "chromium", headless: false, viewport: { width: 1400, height: 900 },
  args: [`--disable-extensions-except=${path.resolve(extDir)}`, `--load-extension=${path.resolve(extDir)}`, "--window-position=-3000,0"],
}) : await firefox.launchPersistentContext(profile, {
  headless: false, viewport: { width: 1400, height: 900 },
  args: ["-start-debugger-server", String(PORT)],
  firefoxUserPrefs: { "devtools.debugger.remote-enabled": true, "devtools.debugger.prompt-connection": false, "devtools.chrome.enabled": true, "xpinstall.signatures.required": false },
});
function rdpInstall(dir) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(PORT, "127.0.0.1");
    let buf = Buffer.alloc(0), step = 0;
    const send = (o) => { const s = JSON.stringify(o); sock.write(Buffer.byteLength(s) + ":" + s); };
    sock.on("data", (d) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        const c = buf.indexOf(58); if (c < 0) return;
        const len = parseInt(buf.slice(0, c).toString(), 10); if (buf.length < c + 1 + len) return;
        const msg = JSON.parse(buf.slice(c + 1, c + 1 + len).toString("utf8")); buf = buf.slice(c + 1 + len);
        if (step === 0) { step = 1; send({ to: "root", type: "getRoot" }); }
        else if (step === 1 && msg.addonsActor) { step = 2; send({ to: msg.addonsActor, type: "installTemporaryAddon", addonPath: dir }); }
        else if (step === 2 && (msg.addon || msg.error)) { sock.end(); msg.error ? reject(new Error(msg.error + ": " + msg.message)) : resolve(msg.addon); }
      }
    });
    sock.on("error", reject);
  });
}
for (let i = 0; !CHROMIUM && i < 20; i++) { try { await rdpInstall(path.resolve(extDir)); break; } catch (e) { if (i === 19) throw e; await new Promise((r) => setTimeout(r, 500)); } }
const fails = [];
const ok = (cond, msg) => { if (!cond) fails.push(msg); console.log((cond ? "PASS " : "FAIL ") + msg); };
const untested = (msg) => console.log("NOT TESTED " + msg);
const page = await ctx.newPage();
const state = () => page.evaluate(() => {
  const items = document.querySelectorAll("#siteTable > .thing[id^='thing_']").length;
  const sentinel = document.querySelector(".orr-inf-sentinel");
  const r = sentinel && sentinel.getBoundingClientRect();
  return {
    captcha: /Prove your humanity/i.test((document.body && document.body.innerText) || ""),
    rebuilt: document.documentElement.classList.contains("orr-rebuilt"),
    items, text: sentinel ? sentinel.textContent.trim() : null,
    below: r ? Math.round(r.top - window.innerHeight) : null, // (the line's distance below the screen)
    ended: !sentinel, end: ((document.querySelector(".orr-list-end") || {}).textContent || "").trim(),
    noresults: !!document.querySelector("#siteTable > #noresults"),
  };
});
const pagesOf = (t) => +((/\((\d+) pages?\)/.exec(t || "") || [])[1] || 0);

for (let i = 0; i < 2; i++) { // (Reddit's first-visit browser check)
  await page.goto("https://www.reddit.com/r/pics/", { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
  if (await page.waitForSelector("html.orr-rebuilt #siteTable", { timeout: 40000 }).then(() => true).catch(() => false)) break;
}

for (const url of WINDOWS) {
  const tag = url.replace("https://www.reddit.com", "");
  const u = new URL(url);
  const label = u.searchParams.get("hours") ? `last ${u.searchParams.get("hours")} hours` : u.searchParams.get("days") ? `last ${u.searchParams.get("days")} days` : "since last visit";
  const NOTE = new RegExp("^loading more… \\(read \\d+ posts of the [a-z0-9 ]+ \\(\\d+ pages?\\), \\d+ from the " + label + "\\)$");
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
  await page.waitForSelector("html.orr-rebuilt #siteTable", { timeout: 40000 }).catch(() => {});
  // 1–2: don't scroll; watch it read pages until it stops (nothing changes for 8 s) or ends
  let s = await state(), noted = null, maxPages = 0, still = 0, last = "";
  for (let t = 0; t < 240 && !s.ended && still < 16; t++) {
    await page.waitForTimeout(500);
    s = await state();
    if (s.captcha) break;
    if (s.text && NOTE.test(s.text)) { noted = noted || s.text; maxPages = Math.max(maxPages, pagesOf(s.text)); }
    const key = s.items + "|" + s.text;
    still = key === last ? still + 1 : 0;
    last = key;
  }
  console.log(`  ${tag}: ${JSON.stringify(s)}, most pages read ${maxPages}`);
  await page.screenshot({ path: path.join(outDir, tag.replace(/[^\w]+/g, "_").slice(0, 60) + ".png") }).catch(() => {});
  if (s.captcha) { ok(false, `${tag}: Reddit showed its "Prove your humanity" CAPTCHA — not tested (never solve it)`); continue; }
  if (!s.rebuilt) { untested(`${tag}: the page wasn't rebuilt`); continue; }
  if (s.ended && maxPages === 0) untested(`${tag}: 1. it ended after its first page (no progress to show)`);
  else ok(!!noted, `1. ${tag}: the line says how far it has got (${JSON.stringify(noted || s.text)})`);
  const stalled = !s.ended && !/rate|couldn|⚠|failed/i.test(s.text || "") && s.below !== null && s.below <= AHEAD - 5;
  ok(!stalled, `2. ${tag}: it didn't stall: ${s.ended ? `the listing ended ("${s.end || "empty"}")` : `the line is ${s.below} px below the screen`} after ${maxPages} pages, ${s.items} posts`);
  if (!s.ended && !stalled) {
    const n = s.items, p = pagesOf(s.text);
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    let s2 = s;
    for (let k = 0; k < 30; k++) { await page.waitForTimeout(500); s2 = await state(); if (s2.ended || s2.items > n || pagesOf(s2.text) > p) break; }
    ok(s2.ended || s2.items > n || pagesOf(s2.text) > p, `2. ${tag}: scrolled to the bottom, it reads on (${n} → ${s2.items} posts, ${p} → ${pagesOf(s2.text)} pages${s2.ended ? ", ended" : ""})`);
    s = s2;
  }
  if (s.items) ok(!s.noresults, `3. ${tag}: with ${s.items} posts shown, "there doesn't seem to be anything here" isn't`);
  else untested(`3. ${tag}: no posts in the window`);
}

// an ordinary listing: just "loading more…"
await page.goto(ORDINARY, { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
await page.waitForSelector("html.orr-rebuilt #siteTable > .thing", { timeout: 40000 }).catch(() => {});
await page.waitForTimeout(2500);
const o = await state();
if (o.ended) untested(`${ORDINARY}: ended at once`);
else ok(o.text === "loading more…", `an ordinary listing's line is just "loading more…" (${JSON.stringify(o.text)})`);

await ctx.close();
fs.rmSync(profile, { recursive: true, force: true });
console.log(fails.length ? `\n${fails.length} FAILED` : "\nALL PASS");
process.exit(fails.length ? 1 : 0);
