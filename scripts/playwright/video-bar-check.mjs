// The video player's own control bar (PR #39, dirkaw, 2026-12-14): one bar over the bottom of
// the video in place of the browser's controls, with play/pause, time, seek, mute + volume,
// a speed menu, loop and fullscreen. Logged out, Firefox (temporary add-on) or Chromium
// (CHROMIUM=1; Playwright's Chromium has no H.264, so Reddit's videos can't play in it and
// the steps that need playback are Firefox-only). On a video post's thread page:
//  1. the browser's controls are off and the bar has all its buttons;
//  2. a click on the video plays it and another pauses it; so does the bar's play button;
//  3. the bar shows while the pointer is over the video, and fades after 2s still while playing;
//  4. a click on the seek bar halfway goes halfway; the time reads it;
//  5. the speed menu sets the speed (and a reload keeps it); loop and mute toggle;
//  6. keyboard: Tab reaches the video and then the bar's buttons (the bar shows meanwhile);
//     (Firefox may Tab into its own picture-in-picture toggle on the video first)
//     Space plays/pauses without scrolling the page; → goes 5 s on;
//  7. fullscreen: the button puts the player (bar included) in fullscreen, Escape leaves it;
//  8. touch (Chromium, a touch tap): the first tap on a playing video shows the bar, not pause;
//  9. a video post's preview in a listing gets the bar too.
//   node video-bar-check.mjs <ext-dir> <out-dir> [<video thread url> [<listing url>]]
import "./hidden-display.mjs"; // keep browser windows off the desktop (Wayland)
import { firefox, chromium } from "playwright";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const [extDir, outDir, threadArg, listArg] = process.argv.slice(2);
const THREAD = threadArg || "https://www.reddit.com/r/interestingasfuck/comments/1yfj5fp/ibuprofen_complex_and_flames/";
const LISTING = listArg || "https://www.reddit.com/r/interestingasfuck/";
fs.mkdirSync(outDir, { recursive: true });
const CHROMIUM = process.env.CHROMIUM === "1";
const PORT = 6000 + Math.floor(Math.random() * 1000);
const fails = [];
const ok = (cond, msg) => { if (!cond) fails.push(msg); console.log((cond ? "PASS " : "FAIL ") + msg); };

const profile = fs.mkdtempSync(path.join(os.tmpdir(), "orr-vbar-"));
const ctx = CHROMIUM ? await chromium.launchPersistentContext(profile, { channel: "chromium", headless: false, viewport: { width: 1400, height: 1000 }, hasTouch: true,
  args: [`--disable-extensions-except=${path.resolve(extDir)}`, `--load-extension=${path.resolve(extDir)}`, "--window-position=-3000,0"] })
  : await firefox.launchPersistentContext(profile, { headless: false, viewport: { width: 1400, height: 1000 }, args: ["-start-debugger-server", String(PORT)],
    firefoxUserPrefs: { "devtools.debugger.remote-enabled": true, "devtools.debugger.prompt-connection": false, "devtools.chrome.enabled": true, "xpinstall.signatures.required": false, "media.autoplay.default": 0 } });
function rdpInstall(dir) { return new Promise((resolve, reject) => { const sock = net.connect(PORT, "127.0.0.1"); let buf = "", step = 0;
  const send = (o) => { const s = JSON.stringify(o); sock.write(Buffer.byteLength(s) + ":" + s); };
  sock.on("data", (d) => { buf += d.toString("utf8"); for (;;) { const c = buf.indexOf(":"); if (c < 0) return; const len = parseInt(buf.slice(0, c), 10); if (buf.length < c + 1 + len) return;
    const m = JSON.parse(buf.slice(c + 1, c + 1 + len)); buf = buf.slice(c + 1 + len);
    if (step === 0) { step = 1; send({ to: "root", type: "getRoot" }); } else if (step === 1 && m.addonsActor) { step = 2; send({ to: m.addonsActor, type: "installTemporaryAddon", addonPath: dir }); }
    else if (step === 2 && (m.addon || m.error)) { sock.end(); m.error ? reject(new Error(m.error)) : resolve(m.addon); } } });
  sock.on("error", reject); }); }
if (!CHROMIUM) for (let i = 0; i < 20; i++) { try { await rdpInstall(path.resolve(extDir)); break; } catch (e) { if (i === 19) throw e; await new Promise((r) => setTimeout(r, 500)); } }
const done = async () => { await ctx.close(); fs.rmSync(profile, { recursive: true, force: true }); console.log(fails.length ? `\n${fails.length} FAILED` : "\nALL PASS"); process.exit(fails.length ? 1 : 0); };

const page = await ctx.newPage();
page.on("console", (m) => { if (/Classic Layout/.test(m.text())) console.log("console:", m.text().slice(0, 200)); });
await page.goto("https://www.reddit.com/", { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {}); // (Reddit's first-visit check)
await page.waitForSelector("html.orr-rebuilt #siteTable .thing.link", { timeout: 40000 }).catch(() => {});
await page.waitForTimeout(1500);

const W = "#siteTable .orr-vhas";
const V = W + " video";
const st = () => page.evaluate((w) => {
  const wrap = document.querySelector(w); if (!wrap) return null;
  const v = wrap.querySelector("video"), bar = wrap.querySelector(".orr-vbar");
  return { paused: v.paused, t: +v.currentTime.toFixed(2), dur: Number.isFinite(v.duration) ? +v.duration.toFixed(2) : null, controls: v.controls || v.hasAttribute("controls"),
    rate: v.playbackRate, loop: v.loop, muted: v.muted, ready: v.readyState, opacity: bar ? +getComputedStyle(bar).opacity : null, time: (wrap.querySelector(".orr-vtime") || {}).textContent,
    cls: wrap.className, full: document.fullscreenElement === wrap, scrollY: window.scrollY, active: document.activeElement && (document.activeElement.className || document.activeElement.tagName) };
}, W);
const waitFor = async (pred, ms = 8000) => { let s; for (let t = 0; t < ms; t += 250) { s = await st(); if (s && pred(s)) return s; await page.waitForTimeout(250); } return s; };

await page.goto(THREAD, { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
await page.waitForSelector(V, { timeout: 40000 }).catch(() => {});
await page.waitForTimeout(2500);
let s = await st();
if (!s) { await page.screenshot({ path: path.join(outDir, "no-video.png") }).catch(() => {}); ok(false, "a video with the bar on " + THREAD + " — not tested (no-video.png)"); await done(); }

// 1. the bar
const parts = await page.evaluate((w) => [".orr-vplay", ".orr-vtime", ".orr-vseek", ".orr-vmute", ".orr-vvolume", ".orr-vspeed", ".orr-vloop", ".orr-vfull"].filter((c) => !document.querySelector(w + " .orr-vbar " + c)), W);
ok(!s.controls && !parts.length, `1. the browser's controls are off; the bar has play, time, seek, volume, speed, loop, fullscreen (missing: ${JSON.stringify(parts)})`);
const box = await page.locator(V).boundingBox();
const mid = { x: box.x + box.width / 2, y: box.y + box.height * 0.4 };
await page.mouse.move(mid.x, mid.y);
await page.waitForTimeout(400);
s = await st();
ok(s.opacity === 1, `3. the bar shows while the pointer is over the video (opacity ${s.opacity})`);
await page.locator(W).screenshot({ path: path.join(outDir, "bar.png") }).catch(() => {});

if (!CHROMIUM) {
  // 2. click / play button
  if (!s.paused) { await page.mouse.click(mid.x, mid.y); s = await waitFor((x) => x.paused); }
  await page.mouse.click(mid.x, mid.y);
  s = await waitFor((x) => !x.paused && x.t > 0.3);
  ok(!s.paused && s.t > 0.3, `2. a click on the video plays it (t=${s.t})`);
  // 3. idle fade while playing (pointer still over the video)
  await page.waitForTimeout(2800);
  s = await st();
  ok(/orr-vidle/.test(s.cls) && s.opacity === 0, `3. while it plays, the bar fades after 2s with the pointer still (opacity ${s.opacity})`);
  await page.mouse.move(mid.x + 10, mid.y + 5);
  await page.waitForTimeout(400);
  ok((await st()).opacity === 1, "3. moving the pointer shows it again");
  await page.mouse.click(mid.x, mid.y);
  s = await waitFor((x) => x.paused);
  ok(s.paused, "2. another click pauses it");
  await page.click(W + " .orr-vplay");
  s = await waitFor((x) => !x.paused);
  ok(!s.paused, "2. the bar's play button plays it");
  await page.click(W + " .orr-vplay");
  s = await waitFor((x) => x.paused);
  ok(s.paused, "2. …and pauses it");
  // 4. seek halfway
  s = await waitFor((x) => x.dur > 0);
  const sk = await page.locator(W + " .orr-vseek .orr-vtrack").boundingBox();
  await page.mouse.click(sk.x + sk.width / 2, sk.y + sk.height / 2);
  s = await waitFor((x) => Math.abs(x.t - x.dur / 2) < x.dur * 0.06);
  ok(s.dur > 0 && Math.abs(s.t - s.dur / 2) < s.dur * 0.06 && /\d:\d\d \/ \d:\d\d/.test(s.time), `4. a click halfway along the seek bar goes halfway (${s.t} of ${s.dur}, "${s.time}")`);
}

// 5. speed, loop, mute
await page.mouse.move(mid.x, mid.y);
await page.click(W + " .orr-vspeed");
await page.waitForTimeout(200);
const menuOpen = await page.evaluate((w) => document.querySelector(w + " .orr-vmenu").classList.contains("open"), W);
await page.click(W + ' .orr-vmenu button[data-rate="1.5"]');
await page.waitForTimeout(300);
s = await st();
const speedText = await page.evaluate((w) => document.querySelector(w + " .orr-vspeed").textContent, W);
const menuClosed = await page.evaluate((w) => !document.querySelector(w + " .orr-vmenu").classList.contains("open"), W);
ok(menuOpen && menuClosed && s.rate === 1.5 && speedText === "1.5×", `5. the speed menu opens and sets 1.5× ("${speedText}", rate ${s.rate}), then closes`);
const loop0 = s.loop;
await page.click(W + " .orr-vloop");
await page.waitForTimeout(200);
s = await st();
ok(s.loop === !loop0, `5. loop toggles (${loop0} → ${s.loop})`);
await page.click(W + " .orr-vloop"); // (back)
const mute0 = s.muted;
await page.click(W + " .orr-vmute");
await page.waitForTimeout(200);
s = await st();
ok(s.muted === !mute0, `5. mute toggles (${mute0} → ${s.muted})`);
await page.click(W + " .orr-vmute"); // (back)

// 6. keyboard (from a stand-in focusable placed just before the post's preview)
await page.evaluate((v) => {
  const el = document.querySelector(v); el.pause();
  const b = document.createElement("button"); b.id = "orr-check-before"; b.textContent = "before";
  const ex = el.closest(".expando"); ex.parentNode.insertBefore(b, ex); b.focus();
}, V);
await page.keyboard.press("Tab");
const onVideo = await page.evaluate((v) => document.activeElement === document.querySelector(v), V);
ok(onVideo, `6. Tab reaches the video (${await page.evaluate(() => document.activeElement.tagName + "." + document.activeElement.className)})`);
// (Firefox may first Tab into the video's own picture-in-picture toggle, which leaves the video
// the active element, and before the first play the big ▶ comes first: up to 3 presses, as
// long as focus stays in the player)
let kb;
for (let i = 0; i < 3; i++) {
  await page.keyboard.press("Tab");
  await page.waitForTimeout(300);
  kb = await page.evaluate((w) => { const a = document.activeElement; const bar = document.querySelector(w + " .orr-vbar"); return { inBar: !!(a && bar.contains(a)), label: a && (a.getAttribute("aria-label") || a.tagName + "." + a.className), opacity: +getComputedStyle(bar).opacity }; }, W);
  const big = await page.evaluate(() => document.activeElement && document.activeElement.classList.contains("orr-vbig"));
  if (kb.inBar || (!big && !/VIDEO/.test(kb.label || ""))) break; // (and the big ▶ before the first play)
}
ok(kb.inBar && kb.opacity === 1, `6. Tab goes on from the video into the bar's buttons, and the bar shows (${JSON.stringify(kb)})`);
await page.evaluate((v) => document.querySelector(v).focus(), V);
if (!CHROMIUM && onVideo) {
  s = await st();
  const y0 = s.scrollY;
  await page.keyboard.press(" ");
  s = await waitFor((x) => !x.paused, 3000);
  ok(!s.paused && s.scrollY === y0, `6. Space on the video plays it, and the page doesn't scroll (playing: ${!s.paused}, scrollY ${y0} → ${s.scrollY})`);
  await page.keyboard.press(" ");
  s = await waitFor((x) => x.paused, 3000);
  ok(s.paused, "6. Space again pauses it");
  const t0 = s.t;
  await page.keyboard.press("ArrowRight");
  s = await waitFor((x) => Math.abs(x.t - Math.min(x.dur, t0 + 5)) < 0.3, 3000);
  ok(s.paused && Math.abs(s.t - Math.min(s.dur, t0 + 5)) < 0.3, `6. → goes 5 s on (${t0} → ${s.t})`);
}
await page.evaluate(() => { const b = document.getElementById("orr-check-before"); if (b) b.remove(); });

// 7. fullscreen
await page.mouse.move(mid.x, mid.y);
await page.click(W + " .orr-vfull");
s = await waitFor((x) => x.full, 4000);
const fsBar = await page.evaluate((w) => { const b = document.querySelector(w + " .orr-vbar").getBoundingClientRect(); return b.bottom > window.innerHeight - 5 && b.width > window.innerWidth - 5; }, W);
ok(s.full && fsBar, `7. the fullscreen button puts the player in fullscreen, with the bar along its bottom (${s.full}, ${fsBar})`);
await page.screenshot({ path: path.join(outDir, "fullscreen.png") }).catch(() => {});
// (Playwright's key presses don't reach Chromium's own Escape-leaves-fullscreen: there, the button)
if (CHROMIUM) await page.click(W + " .orr-vfull"); else await page.keyboard.press("Escape");
s = await waitFor((x) => !x.full, 4000);
ok(!s.full, `7. ${CHROMIUM ? "the button again" : "Escape"} leaves fullscreen`);

// 8. touch (Chromium: a touch tap; the video can't play here, so: a paused video's first tap
// plays — a touch on a paused video asks to play, the bar already shows — and the bar shows)
if (CHROMIUM) {
  await page.mouse.move(5, 5);
  await page.waitForTimeout(400);
  await page.tap(V, { position: { x: box.width / 2, y: box.height * 0.4 } });
  await page.waitForTimeout(400);
  s = await st();
  ok(/orr-vshow/.test(s.cls) && s.opacity === 1, `8. a touch tap shows the bar (opacity ${s.opacity})`);
}

// reload: the speed is remembered (Firefox: in Playwright's Chromium the video never loads)
if (!CHROMIUM) {
await page.reload({ waitUntil: "domcontentloaded" }).catch(() => {});
await page.waitForSelector(V, { timeout: 40000 }).catch(() => {});
await page.waitForTimeout(2000);
s = await st();
ok(s && s.rate === 1.5, `5. a reload keeps the speed (${s && s.rate})`);
}

// 9. a listing's video post preview
await page.goto(LISTING, { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
await page.waitForSelector("html.orr-rebuilt #siteTable .thing.link", { timeout: 30000 }).catch(() => {});
await page.waitForTimeout(2000);
const vid = await page.evaluate(() => { const t = Array.from(document.querySelectorAll("#siteTable > .thing.link")).find((x) => /\bvideo\b/.test((x.querySelector(".expando-button") || { className: "" }).className)); if (t) t.scrollIntoView({ block: "start" }); return t ? t.id : null; });
if (!vid) console.log("NOT TESTED: no video post in " + LISTING);
else {
  await page.click(`#${vid} .expando-button`);
  await page.waitForSelector(`#${vid} .orr-vhas .orr-vbar`, { timeout: 20000 }).catch(() => {});
  const L = await page.evaluate((id) => { const w = document.querySelector(`#${id} .orr-vhas`); const v = w && w.querySelector("video"); return w ? { bar: !!w.querySelector(".orr-vbar"), controls: v.controls } : null; }, vid);
  ok(!!L && L.bar && !L.controls, `9. a video post's preview in the listing has the bar (${JSON.stringify(L)})`);
  await page.locator(`#${vid}`).screenshot({ path: path.join(outDir, "listing.png") }).catch(() => {});
}
await done();
