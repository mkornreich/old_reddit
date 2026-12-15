// The add-on's own video player for a browser that can't play H.264 (softvideo.mjs, 2026-12-15).
// Firefox with its FFmpeg off (media.ffmpeg.enabled=false: no H.264 at all, as on a Linux
// without the system's FFmpeg) — or Chromium (CHROMIUM=1), which has H.264, with the add-on's
// hidden `softVideo: "always"` setting. Logged out:
//  1. the browser can't play H.264 (Firefox) / the setting is on (Chromium);
//  2. a video post's thread: the video plays through the add-on's player — the bar's time
//     goes on, the picture isn't black or scrambled, the sound plays (Web Audio);
//  3. the seek bar goes halfway; pause stops the time, play goes on;
//  4. a listing's video post plays when it's opened (the expando);
//  5. a comment's video (v.redd.it: picture and sound in separate files, from its manifest) plays,
//     with sound.
//   node soft-video-check.mjs <ext-dir> <out-dir> [<video thread> [<listing> [<thread with a comment video>]]]
//   Exits non-zero on failure.
import "./hidden-display.mjs"; // keep browser windows off the desktop (Wayland)
import { firefox, chromium } from "playwright";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const [extDir, outDir, threadArg, listArg, commentArg] = process.argv.slice(2);
const THREAD = threadArg || "https://www.reddit.com/r/mexico/comments/1yl2zaj/";
const LISTING = listArg || "https://www.reddit.com/r/mexico/";
const COMMENT_THREAD = commentArg || "https://www.reddit.com/r/mit/comments/1vbuvby/";
fs.mkdirSync(outDir, { recursive: true });
const CHROMIUM = process.env.CHROMIUM === "1";
const PORT = 6000 + Math.floor(Math.random() * 1000);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "orr-svc-"));
const ctx = CHROMIUM ? await chromium.launchPersistentContext(profile, {
  channel: "chromium", headless: false, viewport: { width: 1400, height: 900 },
  args: [`--disable-extensions-except=${path.resolve(extDir)}`, `--load-extension=${path.resolve(extDir)}`, "--window-position=-3000,0", "--autoplay-policy=no-user-gesture-required"],
}) : await (await firefox.launch({ // (launch, not a persistent profile: there Firefox keeps H.264 with its FFmpeg pref off)
  headless: false,
  args: ["-start-debugger-server", String(PORT)],
  firefoxUserPrefs: {
    "devtools.debugger.remote-enabled": true, "devtools.debugger.prompt-connection": false, "devtools.chrome.enabled": true, "xpinstall.signatures.required": false,
    "media.ffmpeg.enabled": false, // (no H.264 decoder)
    "media.autoplay.default": 0, "media.autoplay.blocking_policy": 0,
  },
})).newContext({ viewport: { width: 1400, height: 900 } });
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
const done = async () => { await ctx.close(); if (ctx.browser()) await ctx.browser().close(); fs.rmSync(profile, { recursive: true, force: true }); console.log(fails.length ? `\n${fails.length} FAILED` : "\nALL PASS"); process.exit(fails.length ? 1 : 0); };
const page = await ctx.newPage();
page.on("console", (m) => { if (/Classic Layout|softvideo|libav|AudioContext/i.test(m.text())) console.log("  console:", m.text().slice(0, 240)); });
page.on("pageerror", (e) => console.log("  pageerror:", String(e).slice(0, 240)));

// 1.
if (CHROMIUM) {
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent("serviceworker", { timeout: 15000 });
  await sw.evaluate(() => chrome.storage.local.set({ softVideo: "always" }));
  ok(true, "1. Chromium: the add-on's player for every video (softVideo: always)");
} else {
  await page.goto("about:blank");
  const can = await page.evaluate(() => document.createElement("video").canPlayType('video/mp4; codecs="avc1.64001F"'));
  ok(can === "", `1. this Firefox can't play H.264 (canPlayType: "${can}")`);
}
for (let i = 0; i < 2; i++) { // (Reddit's first-visit browser check)
  await page.goto(LISTING, { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
  if (await page.waitForSelector("html.orr-rebuilt #siteTable .thing.link", { timeout: 40000 }).then(() => true).catch(() => false)) break;
}
await page.waitForTimeout(1500);

// the state of the video at `sel`: the bar's time, the add-on player's state, the picture's brightness
const vstate = (sel) => page.evaluate((sel) => {
  const v = document.querySelector(sel);
  if (!v) return null;
  const wrap = v.closest(".orr-video-wrap");
  let bright = null, spread = null, rows = null;
  try {
    if (v.videoWidth) {
      const W = 160, H = 90;
      const c = document.createElement("canvas");
      c.width = W; c.height = H;
      const g = c.getContext("2d");
      g.drawImage(v, 0, 0, W, H);
      const d = g.getImageData(0, 0, W, H).data;
      let sum = 0, min = 255, max = 0, dv = 0, dh = 0;
      const lum = (x, y) => { const i = (y * W + x) * 4; return (d[i] + d[i + 1] + d[i + 2]) / 3; };
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        const l = lum(x, y); sum += l; min = Math.min(min, l); max = Math.max(max, l);
        if (y) dv += Math.abs(l - lum(x, y - 1));
        if (x) dh += Math.abs(l - lum(x - 1, y));
      }
      bright = Math.round(sum / (W * H)); spread = Math.round(max - min);
      // (a picture whose lines are drawn with the wrong stride is streaks: it changes far more
      // from one line to the next than along a line)
      rows = +(dv / Math.max(1, dh)).toFixed(2);
    }
  } catch (e) { bright = "err " + e.message; }
  return { soft: v.getAttribute("data-orr-soft"), audio: v.getAttribute("data-orr-soft-audio"), time: wrap && (wrap.querySelector(".orr-vtime") || {}).textContent,
    w: v.videoWidth, h: v.videoHeight, stream: !!v.srcObject, muted: v.muted, bright, spread, rows };
}, sel);
const secs = (s) => { const m = /^(\d+):(\d\d)/.exec((s && s.time) || ""); return m ? +m[1] * 60 + +m[2] : -1; };
const total = (s) => { const m = /\/ (\d+):(\d\d)/.exec((s && s.time) || ""); return m ? +m[1] * 60 + +m[2] : -1; };
const waitState = async (sel, pred, ms = 20000) => { let s; for (let t = 0; t < ms; t += 400) { s = await vstate(sel); if (s && pred(s)) return s; await page.waitForTimeout(400); } return s; };

// 2. a video post's thread
await page.goto(THREAD, { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
const V = "#siteTable .thing.link .expando video";
await page.waitForSelector(V + "[data-orr-soft]", { timeout: 40000 }).catch(() => {});
await page.waitForTimeout(1500);
let s = await vstate(V);
if (!s || !s.soft) { await page.screenshot({ path: path.join(outDir, "thread.png") }).catch(() => {}); ok(false, `2. the thread's video is the add-on player's (${JSON.stringify(s)})`); await done(); }
await page.evaluate((v) => document.querySelector(v).scrollIntoView({ block: "center" }), V);
await page.click("#siteTable .thing.link .expando .orr-vplay");
s = await waitState(V, (x) => x.soft === "playing" && secs(x) >= 3 && x.w > 0, 30000);
await page.locator(V).screenshot({ path: path.join(outDir, "playing.png") }).catch(() => {});
ok(s.soft === "playing" && secs(s) >= 3 && s.stream && s.w > 0, `2. it plays through the add-on's player: the time goes on, the <video> shows its pictures (${JSON.stringify(s)})`);
ok(typeof s.bright === "number" && s.spread > 30, `2. the picture isn't blank (brightness ${s.bright}, spread ${s.spread})`);
ok(typeof s.rows === "number" && s.rows < 2.5, `2. the picture isn't scrambled: its lines line up (change down / across: ${s.rows})`);
ok(s.audio === "1", `2. the sound plays (Web Audio running: ${s.audio})`);
const dur = total(s);
ok(dur > 10, `2. the bar knows the length (${s.time})`);

// 3. seek, pause, play
const track = await page.locator("#siteTable .thing.link .expando .orr-vseek .orr-vtrack").boundingBox();
await page.mouse.move(track.x + 10, track.y + track.height / 2);
await page.mouse.click(track.x + track.width / 2, track.y + track.height / 2);
s = await waitState(V, (x) => Math.abs(secs(x) - dur / 2) <= 3 && x.soft === "playing", 15000);
ok(Math.abs(secs(s) - dur / 2) <= 3 && s.soft === "playing", `3. the seek bar goes halfway and it plays on (${s.time}, ${s.soft})`);
await page.mouse.move(track.x + 10, track.y + track.height / 2);
await page.click("#siteTable .thing.link .expando .orr-vplay");
s = await waitState(V, (x) => x.soft === "paused", 5000);
await page.waitForTimeout(1500);
const s2 = await vstate(V);
ok(s.soft === "paused" && s2.time === s.time, `3. pause stops it (${s.time} → ${s2.time})`);
await page.click("#siteTable .thing.link .expando .orr-vplay");
s = await waitState(V, (x) => x.soft === "playing" && secs(x) >= secs(s2) + 2, 10000);
ok(s.soft === "playing" && secs(s) >= secs(s2) + 2 && s.audio === "1", `3. play goes on from there, with its sound (${s2.time} → ${s.time}, Web Audio running: ${s.audio})`);
await page.click("#siteTable .thing.link .expando .orr-vplay"); // (pause it again)

// 4. a listing's video post
await page.goto(LISTING, { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
await page.waitForSelector("html.orr-rebuilt #siteTable .thing.link", { timeout: 40000 }).catch(() => {});
await page.waitForTimeout(1500);
const thingId = await page.evaluate(() => { const t = Array.from(document.querySelectorAll("#siteTable > .thing.link")).find((x) => x.querySelector(".expando-button.video")); if (t) t.scrollIntoView({ block: "start" }); return t ? t.id : null; });
if (!thingId) untested("4. a listing's video post — none on " + LISTING);
else {
  await page.click(`#${thingId} .expando-button`);
  const LV = `#${thingId} .expando video`;
  await page.waitForSelector(LV + "[data-orr-soft]", { timeout: 15000 }).catch(() => {});
  // (opening it plays it: a click on play now would pause it)
  s = await waitState(LV, (x) => x.soft === "playing" && secs(x) >= 2 && x.w > 0, 30000);
  ok(s && s.soft === "playing" && secs(s) >= 2 && s.w > 0, `4. a listing's video post plays when it's opened (${JSON.stringify(s)})`);
}

// 5. a comment's video: v.redd.it, picture and sound in two files
await page.goto(COMMENT_THREAD, { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
const CV = ".commentarea video[data-dash-url]";
const got = await page.waitForSelector(CV + "[data-orr-soft]", { timeout: 40000 }).then(() => true).catch(() => false);
if (!got) untested("5. a comment's video — none on " + COMMENT_THREAD);
else {
  await page.waitForTimeout(1000);
  await page.evaluate((v) => document.querySelector(v).scrollIntoView({ block: "center" }), CV);
  // (the browser's own controls can't start the add-on's player: the video gets the add-on's bar)
  const cb = await page.$(".commentarea .orr-video-wrap .orr-vplay");
  ok(!!cb && !(await page.$eval(CV, (v) => v.controls)), "5. the comment's video has the add-on's bar, not the browser's controls");
  if (cb) await cb.click();
  s = await waitState(CV, (x) => x.soft === "playing" && secs(x) >= 2 && x.w > 0, cb ? 30000 : 0);
  await page.locator(CV).screenshot({ path: path.join(outDir, "comment-video.png") }).catch(() => {});
  ok(s && s.soft === "playing" && secs(s) >= 2 && s.w > 0 && s.audio === "1", `5. a comment's v.redd.it video plays, with sound (${JSON.stringify(s)})`);
}
await done();
