// A gallery's picture captions (2026-12-07: "make it so I can see the image captions" on an
// r/popculturechat gallery). Reddit gives each picture a caption, and optionally a link, in
// <gallery-caption image-caption="…" outbound-url="…"> (logged out) or gallery_data.items[].caption
// (the JSON). Opens a gallery post logged out and compares what the add-on shows with what
// Reddit's own page says, picture by picture:
//  1. the first picture's caption shows under the gallery, and each picture's alt text is its caption;
//  2. "next ›" and the arrow keys (pointer over the gallery) show the next picture's caption;
//  3. the full-screen viewer (click the picture) shows the caption too, and keeps it in step with
//     its own arrows; Escape closes it.
//   node gallery-caption-check.mjs <ext-dir> <out-dir> [<gallery post URL>]   CHROMIUM=1: Chromium.
import "./hidden-display.mjs"; // keep browser windows off the desktop (Wayland)
import { firefox, chromium } from "playwright";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const [extDir, outDir, urlArg] = process.argv.slice(2);
const URL_ = urlArg || "https://www.reddit.com/r/popculturechat/comments/1yeelbz/now_that_2026_comes_to_an_end_here_are_some/";
fs.mkdirSync(outDir, { recursive: true });
const CHROMIUM = process.env.CHROMIUM === "1";
const PORT = 6000 + Math.floor(Math.random() * 1000);
const fails = [];
const ok = (cond, msg) => { if (!cond) fails.push(msg); console.log((cond ? "PASS " : "FAIL ") + msg); };

const profile = fs.mkdtempSync(path.join(os.tmpdir(), "orr-gcap-"));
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

const page = await ctx.newPage();
page.on("console", (m) => { if (/Classic Layout/.test(m.text())) console.log("console:", m.text().slice(0, 200)); });
await page.goto("https://www.reddit.com/", { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {}); // (Reddit's first-visit check)
await page.waitForSelector("html.orr-rebuilt #siteTable .thing.link", { timeout: 40000 }).catch(() => {});
await page.waitForTimeout(1500);
await page.goto(URL_, { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
await page.waitForSelector("html.orr-rebuilt .orr-gallery", { timeout: 40000 }).catch(() => {});
await page.waitForTimeout(2500);
if (!(await page.$(".orr-gallery"))) {
  await page.screenshot({ path: path.join(outDir, "no-gallery.png") }).catch(() => {});
  console.log("NOT TESTED: no rebuilt gallery on", page.url(), "(screenshot: no-gallery.png)");
  await ctx.close(); fs.rmSync(profile, { recursive: true, force: true }); process.exit(0);
}
// What Reddit's own page says each picture's caption is.
const want = await page.evaluate(async (u) => {
  const html = await (await fetch(u, { credentials: "include" })).text();
  const doc = new DOMParser().parseFromString(html, "text/html");
  return Array.from(doc.querySelectorAll("shreddit-post gallery-carousel li[slot^='page-']")).map((li) => { const c = li.querySelector("gallery-caption"); return (c && c.getAttribute("image-caption") || "").trim(); });
}, URL_);
console.log("Reddit's captions:", JSON.stringify(want));
if (!want.some(Boolean)) { console.log("NOT TESTED: this gallery has no captions"); await ctx.close(); fs.rmSync(profile, { recursive: true, force: true }); process.exit(0); }

const shown = () => page.evaluate(() => { const c = document.querySelector(".orr-gallery > .orr-gcaption"); return c ? c.textContent.trim() : null; });
const alts = await page.evaluate(() => Array.from(document.querySelectorAll(".orr-gallery .orr-gimg")).map((im) => im.getAttribute("alt") || ""));
ok(await shown() === want[0], `1. the first picture's caption shows under the gallery ("${await shown()}")`);
ok(alts.length === want.length && alts.every((a, i) => a === want[i]), `1. each picture's alt text is its caption (${alts.length} pictures)`);
await page.locator(".orr-gallery").first().screenshot({ path: path.join(outDir, "gallery.png") }).catch(() => {});

await page.click(".orr-gallery .orr-gnav[data-d='1']");
await page.waitForTimeout(300);
ok(await shown() === want[1], `2. "next ›" shows the second picture's caption ("${await shown()}")`);
await page.hover(".orr-gallery .orr-gimg.active");
await page.keyboard.press("ArrowRight");
await page.waitForTimeout(300);
const idxKey = await page.evaluate(() => document.querySelector(".orr-gallery").getAttribute("data-idx"));
ok(idxKey === "2" && await shown() === want[2], `2. the arrow key (pointer over the gallery) shows the third one's (picture ${+idxKey + 1}: "${await shown()}")`);
await page.click(".orr-gallery .orr-gnav[data-d='-1']");
await page.waitForTimeout(300);

await page.click(".orr-gallery .orr-gimg.active");
await page.waitForSelector("#orr-lightbox", { timeout: 5000 }).catch(() => {});
await page.waitForTimeout(800);
const lb = () => page.evaluate(() => { const c = document.getElementById("orr-lb-caption"); return c ? c.textContent.trim() : null; });
ok(await lb() === want[1], `3. the full-screen viewer shows the picture's caption ("${await lb()}")`);
await page.screenshot({ path: path.join(outDir, "lightbox.png") }).catch(() => {});
await page.keyboard.press("ArrowRight");
await page.waitForTimeout(400);
ok(await lb() === want[2], `3. its arrow keeps the caption in step ("${await lb()}")`);
await page.click("#orr-lightbox .orr-lb-prev");
await page.waitForTimeout(400);
ok(await lb() === want[1], `3. so does its ‹ button ("${await lb()}")`);
await page.keyboard.press("Escape");
await page.waitForTimeout(300);
ok(!(await page.$("#orr-lightbox")), "3. Escape closes it");

await ctx.close();
fs.rmSync(profile, { recursive: true, force: true });
console.log(fails.length ? `\n${fails.length} FAILED` : "\nALL PASS");
process.exit(fails.length ? 1 : 0);
