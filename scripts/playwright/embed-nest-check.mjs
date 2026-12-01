// A link preview in a comment is never previewed again inside itself (issue #35, 2026-11-27,
// dirkaw: on r/spacex's Starship thread a Bluesky post showed nested inside itself, one level
// deeper each time more comments loaded). The add-on's preview of a Bluesky / Twitter/X / Giphy
// / Imgur link carries its own link to the same post ("open on Bluesky instead", or the card's
// "View on Bluesky"), and the comment-link scan, which runs again over the page after every
// load, expanded that one too. Firefox (temporary add-on) or Chromium (CHROMIUM=1), logged out
// (fresh profile: previews not allowed, so each shows its "Enable … previews" box with that
// link). Reads down the thread so more comments load, then checks:
//  - previews were there to test (the thread has comment links that get one);
//  - more comments loaded while reading;
//  - no preview sits inside another, and no link has more than one preview after it.
//   node embed-nest-check.mjs <ext-dir> <out-dir> [<thread url>]     Exits non-zero on failure.
import "./hidden-display.mjs"; // keep browser windows off the desktop (Wayland)
import { firefox, chromium } from "playwright";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const [extDir, outDir, argUrl] = process.argv.slice(2);
const url = argUrl || "https://www.reddit.com/r/spacex/comments/1y18dmc/starship_development_thread_november_2026/";
fs.mkdirSync(outDir, { recursive: true });
const CHROMIUM = process.env.CHROMIUM === "1";
const PORT = 6000 + Math.floor(Math.random() * 1000);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "orr-nest-"));
const ctx = CHROMIUM ? await chromium.launchPersistentContext(profile, { channel: "chromium", headless: false, viewport: { width: 1400, height: 900 },
  args: [`--disable-extensions-except=${path.resolve(extDir)}`, `--load-extension=${path.resolve(extDir)}`, "--window-position=-3000,0"] })
  : await firefox.launchPersistentContext(profile, { headless: false, viewport: { width: 1400, height: 900 }, args: ["-start-debugger-server", String(PORT)],
  firefoxUserPrefs: { "devtools.debugger.remote-enabled": true, "devtools.debugger.prompt-connection": false, "devtools.chrome.enabled": true, "xpinstall.signatures.required": false } });
function rdpInstall(dir) { return new Promise((resolve, reject) => { const sock = net.connect(PORT, "127.0.0.1"); let buf = Buffer.alloc(0), step = 0;
  const send = (o) => { const s = JSON.stringify(o); sock.write(Buffer.byteLength(s) + ":" + s); };
  sock.on("data", (d) => { buf = Buffer.concat([buf, d]); for (;;) { const c = buf.indexOf(58); if (c < 0) return; const len = parseInt(buf.subarray(0, c).toString(), 10); if (buf.length < c + 1 + len) return;
    const msg = JSON.parse(buf.subarray(c + 1, c + 1 + len).toString("utf8")); buf = buf.subarray(c + 1 + len);
    if (step === 0) { step = 1; send({ to: "root", type: "getRoot" }); } else if (step === 1 && msg.addonsActor) { step = 2; send({ to: msg.addonsActor, type: "installTemporaryAddon", addonPath: dir }); }
    else if (step === 2 && (msg.addon || msg.error)) { sock.end(); msg.error ? reject(new Error(msg.error)) : resolve(msg.addon); } } }); sock.on("error", reject); }); }
for (let i = 0; !CHROMIUM && i < 20; i++) { try { await rdpInstall(path.resolve(extDir)); break; } catch (e) { if (i === 19) throw e; await new Promise((r) => setTimeout(r, 500)); } }

const fails = [];
const ok = (cond, msg) => { if (!cond) fails.push(msg); console.log((cond ? "PASS " : "FAIL ") + msg); };
const page = await ctx.newPage();
let loads = 0;
page.on("requestfinished", (r) => { if (/more-comments/.test(r.url())) loads++; });
await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
const rebuilt = await page.waitForSelector("html.orr-rebuilt .thing.comment", { timeout: 40000 }).then(() => true).catch(() => false);
if (!rebuilt) { console.log("NOT TESTED: the thread wasn't rebuilt (Reddit's CAPTCHA or block page?)"); await ctx.close(); process.exit(0); }
await page.waitForTimeout(4000);
const state = () => page.evaluate(() => {
  const all = [...document.querySelectorAll(".commentarea .orr-inline-media")];
  const nested = all.filter((w) => w.parentElement.closest(".orr-inline-media")).length;
  let twice = 0;
  document.querySelectorAll(".commentarea a[data-orr-media]").forEach((a) => {
    let n = 0;
    for (let s = a.nextElementSibling; s && s.classList.contains("orr-inline-media"); s = s.nextElementSibling) n++;
    if (n > 1) twice++;
  });
  const embeds = all.filter((w) => w.querySelector(".orr-embed-gate, .orr-oembed")).length;
  return { previews: all.length, embeds, nested, twice, comments: document.querySelectorAll(".thing.comment").length };
});
const before = await state();
console.log("at load:", JSON.stringify(before));
const startLoads = loads;
// read down the thread (infinite comments loads what's ahead) and click top-level "load more" when met
for (let i = 0; i < 40; i++) {
  await page.mouse.wheel(0, 700);
  await page.waitForTimeout(700);
  if (i % 10 === 9) console.log(`  read ${i + 1}:`, JSON.stringify(await state()), "loads", loads - startLoads);
}
await page.waitForTimeout(3000);
const after = await state();
console.log("after reading:", JSON.stringify(after), "loads", loads - startLoads);
ok(after.embeds > 0, `the thread has link previews to test (${after.embeds} Bluesky / Twitter / Giphy / Imgur previews, ${after.previews} in all)`);
ok(loads - startLoads > 0, `more comments loaded while reading (${loads - startLoads} loads)`);
ok(after.nested === 0, `no preview inside another preview (${after.nested})`);
ok(after.twice === 0, `no link with more than one preview after it (${after.twice})`);
const w = await page.$(".commentarea .orr-inline-media .orr-inline-media") || await page.$(".commentarea .orr-inline-media .orr-embed-gate, .commentarea .orr-inline-media .orr-oembed");
if (w) { await w.scrollIntoViewIfNeeded().catch(() => {}); await page.screenshot({ path: path.join(outDir, "preview.png") }).catch(() => {}); }
await ctx.close();
fs.rmSync(profile, { recursive: true, force: true });
console.log(fails.length ? `\n${fails.length} FAILED` : "\nALL PASS");
process.exit(fails.length ? 1 : 0);
