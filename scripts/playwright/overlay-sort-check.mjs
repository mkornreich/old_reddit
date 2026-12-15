// PR #36 (dirkaw, 2026-12-02): media overlays only on hover, and "make … the default sort" on a
// subreddit's hover card. Firefox (temporary add-on) or Chromium (CHROMIUM=1), logged out.
//  Overlays:
//   - a video post: its download button (⤓) is hidden until the pointer is over it (since
//     PR #39 the video has the add-on's own control bar, checked by video-bar-check.mjs; for a
//     video with the browser's controls, the rest of this item and the next apply);
//   - a video with the browser's controls: its download button (⤓) and its controls are hidden until the pointer is
//     over it, shown while it is, hidden again after; a touch tap shows the controls;
//   - the keyboard still reaches the video (Shift+Tab from its download button): its controls
//     show while it has focus, the mouse passing over and away doesn't hide them then, and
//     tabbing on past it does (the PR hid them from Chrome's Tab order; fixed on top of it);
//   - a picture post's download button: hidden, then shown on hover;
//   - a video in a comment (r/mit 1vbuvby): its controls also show only on hover.
//  Default sort:
//   - on r/technology/top/?t=week, hovering the page name offers "make top (past week) the
//     default sort"; a click confirms (with undo), and r/technology/ opened fresh lands on
//     top of the past week, whose card then says "default sort: … ✓";
//   - "make new …" then undo leaves top (past week); making hot the default removes it;
//   - a combined listing (r/technology+hardware/new/): "multi" has a card ("2 subreddits
//     combined") offering new; opened fresh it lands on /new/;
//   - r/popular and a thread page offer no default sort.
//   node overlay-sort-check.mjs <ext-dir> <out-dir>      Exits non-zero on failure.
import "./hidden-display.mjs"; // keep browser windows off the desktop (Wayland)
import { firefox, chromium } from "playwright";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const [extDir, outDir] = process.argv.slice(2);
fs.mkdirSync(outDir, { recursive: true });
const CHROMIUM = process.env.CHROMIUM === "1";
const PORT = 6000 + Math.floor(Math.random() * 1000);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "orr-os-"));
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
const R = "https://www.reddit.com";
const away = () => page.mouse.move(1390, 890);
async function open(url, sel) {
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
  return page.waitForSelector(sel || "html.orr-rebuilt #siteTable .thing", { timeout: 40000 }).then(() => true).catch(() => false);
}
async function firstPostOfType(sub, type) {
  return page.evaluate(async ([sub, type]) => {
    const r = await fetch("/svc/shreddit/community-more-posts/hot/?name=" + sub, { credentials: "include" });
    const d = new DOMParser().parseFromString(await r.text(), "text/html");
    const p = d.querySelector(`shreddit-post[post-type='${type}']`);
    return p && p.getAttribute("permalink");
  }, [sub, type]);
}
// what a media element's overlays look like now
const overlays = (sel) => page.evaluate((sel) => {
  const v = document.querySelector(sel);
  if (!v) return null;
  const box = v.closest(".orr-video-wrap, .orr-resizable, .orr-inline-img") || v.parentElement;
  const dl = box && box.querySelector(":scope > a.orr-dl");
  return { controls: v.tagName === "VIDEO" ? v.controls : null, dl: dl ? getComputedStyle(dl).opacity : null };
}, sel);
async function hoverCenter(sel) {
  await page.evaluate((sel) => document.querySelector(sel).scrollIntoView({ block: "center" }), sel);
  await page.waitForTimeout(300);
  const b = await (await page.$(sel)).boundingBox();
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 3 });
  await page.waitForTimeout(500);
}

// warm-up: Reddit's first-visit browser check
await open(R + "/r/technology/");
await page.waitForTimeout(1500);

// ---- overlays: a video post
const vpost = await firstPostOfType("nextfuckinglevel", "video");
if (!vpost) ok(false, "found a video post to test");
else {
  await open(R + vpost);
  await page.waitForSelector("#siteTable .orr-video-wrap video", { timeout: 20000 }).catch(() => {});
  await page.waitForTimeout(1500);
  const V = "#siteTable .orr-video-wrap video";
  await page.evaluate((V) => { const v = document.querySelector(V); if (v) v.scrollIntoView({ block: "center" }); }, V);
  await away(); await page.waitForTimeout(500);
  const o0 = await overlays(V);
  await hoverCenter(V);
  const o1 = await overlays(V);
  await away(); await page.waitForTimeout(500);
  const o2 = await overlays(V);
  console.log("video post", vpost.slice(0, 60), JSON.stringify({ away: o0, over: o1, after: o2 }));
  // (since PR #39 a post's video has the add-on's own control bar instead of the browser's
  // controls — video-bar-check.mjs checks the bar; here, just the download button)
  const hasBar = await page.evaluate((V) => !!document.querySelector(V).closest(".orr-vhas"), V);
  if (hasBar) {
    ok(o0 && o0.controls === false && o0.dl === "0", `video post (the player's own bar): no browser controls; download button hidden until hovered (${JSON.stringify(o0)})`);
    ok(o1 && o1.controls === false && o1.dl === "1", `video post: the download button shows while the pointer is over it (${JSON.stringify(o1)})`);
    ok(o2 && o2.dl === "0", `video post: hidden again once it leaves (${JSON.stringify(o2)})`);
  } else {
  ok(o0 && o0.controls === false && o0.dl === "0", `video post: controls and download button hidden until hovered (${JSON.stringify(o0)})`);
  ok(o1 && o1.controls === true && o1.dl === "1", `video post: both shown while the pointer is over it (${JSON.stringify(o1)})`);
  ok(o2 && o2.controls === false && o2.dl === "0", `video post: hidden again once it leaves (${JSON.stringify(o2)})`);
  // keyboard: Shift+Tab back from its download button reaches the video (a <video> without
  // controls has no place in Chrome's Tab order), and its controls show while it has focus
  await page.evaluate((V) => { const w = document.querySelector(V).closest(".orr-video-wrap"); const dl = w && w.querySelector(":scope > a.orr-dl"); if (dl) dl.focus(); }, V);
  // (between them sit the add-on's own speed / loop buttons: Shift+Tab until the video, at most 5)
  for (let i = 0; i < 5; i++) {
    await page.keyboard.press("Shift+Tab"); await page.waitForTimeout(150);
    const at = await page.evaluate((V) => { const v = document.querySelector(V); const a = document.activeElement; return a === v ? "video" : v.closest(".orr-video-wrap").contains(a) ? "inside" : "outside"; }, V);
    if (at !== "inside") break;
  }
  await page.waitForTimeout(150);
  const kb = await page.evaluate((V) => { const v = document.querySelector(V); return { focused: document.activeElement === v, controls: v.controls }; }, V);
  await hoverCenter(V); await away(); await page.waitForTimeout(300);
  kb.afterMouse = await page.evaluate((V) => document.querySelector(V).controls, V);
  for (let i = 0; i < 6; i++) { // Tab on until focus leaves the video's box
    await page.keyboard.press("Tab"); await page.waitForTimeout(150);
    const inside = await page.evaluate((V) => document.querySelector(V).closest(".orr-video-wrap").contains(document.activeElement), V);
    if (!inside) break;
  }
  await page.waitForTimeout(150);
  kb.tabbedOn = await page.evaluate((V) => { const v = document.querySelector(V); return { controls: v.controls, elsewhere: document.activeElement !== v }; }, V);
  console.log("keyboard", JSON.stringify(kb));
  ok(kb.focused && kb.controls === true, `video post: Shift+Tab back from its download button reaches the video, and its controls show (${JSON.stringify([kb.focused, kb.controls])})`);
  ok(kb.afterMouse === true, `video post: the mouse passing over and away doesn't hide them while it has keyboard focus (${kb.afterMouse})`);
  ok(kb.tabbedOn.elsewhere && kb.tabbedOn.controls === false, `video post: tabbing on past it hides them again (${JSON.stringify(kb.tabbedOn)})`);
  const tap = await page.evaluate((V) => {
    const v = document.querySelector(V);
    v.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch" }));
    return v.controls;
  }, V);
  ok(tap === true, `video post: a touch tap shows the controls (${tap})`);
  }
}

// ---- overlays: a picture post
const ipost = await firstPostOfType("pics", "image");
if (!ipost) ok(false, "found a picture post to test");
else {
  await open(R + ipost);
  await page.waitForSelector("#siteTable .orr-resizable > a.orr-dl", { timeout: 20000 }).catch(() => {});
  const I = "#siteTable .orr-resizable img.preview";
  await page.evaluate((I) => { const v = document.querySelector(I); if (v) v.scrollIntoView({ block: "center" }); }, I);
  await away(); await page.waitForTimeout(500);
  const p0 = await overlays(I);
  await hoverCenter(I);
  const p1 = await overlays(I);
  console.log("picture post", ipost.slice(0, 60), JSON.stringify({ away: p0, over: p1 }));
  ok(p0 && p0.dl === "0" && p1 && p1.dl === "1", `picture post: download button hidden until hovered, then shown (${JSON.stringify([p0, p1])})`);
}

// ---- overlays: a video in a comment
await open(R + "/r/mit/comments/1vbuvby/there_are_two_kinds_of_classes_at_mit/", "html.orr-rebuilt .thing.comment");
await page.waitForSelector(".commentarea .orr-inline-media video", { timeout: 20000 }).catch(() => {});
await page.waitForTimeout(1500);
const C = ".commentarea .orr-inline-media video";
if (!(await page.$(C))) ok(false, "the r/mit comment's video is there");
else {
  await away(); await page.waitForTimeout(400);
  const c0 = await overlays(C);
  await hoverCenter(C);
  const c1 = await overlays(C);
  await away(); await page.waitForTimeout(400);
  const c2 = await overlays(C);
  ok(c0.controls === false && c1.controls === true && c2.controls === false, `a comment's video: controls only while hovered (${[c0.controls, c1.controls, c2.controls]})`);
}

// ---- default sort
async function cardText(sel) {
  await away(); await page.waitForTimeout(400);
  await page.hover(sel).catch(() => {});
  await page.waitForFunction(() => { const c = document.getElementById("orr-hovercard"); return c && c.style.display === "block" && c.textContent.trim(); }, null, { timeout: 15000 }).catch(() => {});
  await page.waitForTimeout(300);
  return page.evaluate(() => { const c = document.getElementById("orr-hovercard"); return c && c.style.display === "block" ? c.textContent.replace(/\s+/g, " ").trim() : ""; });
}
async function clickSortBtn() {
  await page.click("#orr-hovercard .orr-defsortbtn").catch(() => {});
  await page.waitForTimeout(600);
  return page.evaluate(() => { const t = document.getElementById("orr-toast"); return t ? t.textContent.replace(/\s+/g, " ").trim() : ""; });
}
const landed = async (url) => { await open(url); await page.waitForTimeout(800); const u = new URL(page.url()); return u.pathname + u.search; };

await open(R + "/r/technology/top/?t=week");
let t = await cardText("#header .pagename a");
ok(/make top \(past week\) the default sort/.test(t), `r/technology top/week: the card offers "make top (past week) the default sort" ("${t.slice(-60)}")`);
let toast = await clickSortBtn();
ok(/Default sort for r\/technology: top \(past week\)/i.test(toast) && /undo/.test(toast), `a click confirms it, with undo ("${toast}")`);
let at = await landed(R + "/r/technology/");
ok(/^\/r\/technology\/top\/?\?t=week$/.test(at), `r/technology/ opened fresh lands on top of the past week (${at})`);
t = await cardText("#header .pagename a");
ok(/default sort: top \(past week\) ✓/.test(t), `its card then says "default sort: top (past week) ✓" ("${t.slice(-45)}")`);
await open(R + "/r/technology/new/");
t = await cardText("#header .pagename a");
toast = await clickSortBtn();
await page.click("#orr-toast a").catch(() => {});
await page.waitForTimeout(800);
at = await landed(R + "/r/technology/");
ok(/make new the default sort/.test(t) && /^\/r\/technology\/top\/?\?t=week$/.test(at), `"make new …" then undo leaves top (past week) (${at})`);
await open(R + "/r/technology/hot/");
t = await cardText("#header .pagename a");
toast = await clickSortBtn();
at = await landed(R + "/r/technology/");
ok(/make hot the default sort/.test(t) && /^\/r\/technology\/?$/.test(at), `making hot the default removes it: r/technology/ stays (${at})`);

await open(R + "/r/technology+hardware/new/");
t = await cardText("#header .pagename a");
// (Reddit sends a combined listing to its names in alphabetical order: r/hardware+technology)
ok(/r\/(technology\+hardware|hardware\+technology)/.test(t) && /2 subreddits combined/.test(t) && /make new the default sort/.test(t), `r/technology+hardware/new/: "multi" has a card offering new ("${t}")`);
toast = await clickSortBtn();
at = await landed(R + "/r/technology+hardware/");
ok(/^\/r\/(technology\+hardware|hardware\+technology)\/new\/?$/.test(at), `the combined listing opened fresh lands on /new/ (${at})`);

await open(R + "/r/popular/");
t = await cardText("#header .pagename a");
ok(!/default sort/.test(t), `r/popular: no default sort offered ("${t.slice(0, 50)}")`);
await open(R + "/r/mit/comments/1vbuvby/there_are_two_kinds_of_classes_at_mit/", "html.orr-rebuilt .thing.comment");
t = await cardText("#header .pagename a");
ok(t && !/default sort/.test(t), `a thread page: the card offers no default sort ("${t.slice(0, 50)}")`);

await page.screenshot({ path: path.join(outDir, "end.png") }).catch(() => {});
await ctx.close();
fs.rmSync(profile, { recursive: true, force: true });
console.log(fails.length ? `\n${fails.length} FAILED` : "\nALL PASS");
process.exit(fails.length ? 1 : 0);
