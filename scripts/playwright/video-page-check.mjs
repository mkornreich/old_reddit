// A Reddit video opened as a page (2026-12-15): v.redd.it/<id> used to send the browser to the
// video's post; now it sends it to www.reddit.com/video/<id>, which Reddit refuses logged out
// ("You've been blocked by network security"). The add-on looks the post up on Reddit's
// /media?url=https://v.redd.it/<id> page and opens it. Firefox (temporary add-on) or Chromium
// (CHROMIUM=1; its Playwright build has no H.264, so the play step is Firefox-only), logged out:
//  1. www.reddit.com/video/<id> opens the video's post, rebuilt, with its video;
//  2. the video plays there (Firefox: with a sound track);
//  3. Back goes to the page before, not to /video/<id>;
//  4. v.redd.it/<id> (a link to the video) ends up at the post too;
//  5. the post's title links to the post, and a listing's video posts' titles too, not v.redd.it;
//  6. a /video/ id with no post leaves Reddit's page (shown, not hidden) and says why in the console.
//   node video-page-check.mjs <ext-dir> <out-dir> [<video id> <its post's path> [<listing url>]]
//   Exits non-zero on failure.
import "./hidden-display.mjs"; // keep browser windows off the desktop (Wayland)
import { firefox, chromium } from "playwright";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const [extDir, outDir, vidArg, postArg, listArg] = process.argv.slice(2);
const VID = vidArg || "t67eeia6dm7i1";
const POST = postArg || "/r/mexico/comments/1yl2zaj/"; // (its permalink starts so)
const LISTING = listArg || "https://www.reddit.com/r/mexico/";
fs.mkdirSync(outDir, { recursive: true });
const CHROMIUM = process.env.CHROMIUM === "1";
const PORT = 6000 + Math.floor(Math.random() * 1000);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "orr-vpc-"));
const ctx = CHROMIUM ? await chromium.launchPersistentContext(profile, {
  channel: "chromium", headless: false, viewport: { width: 1400, height: 900 },
  args: [`--disable-extensions-except=${path.resolve(extDir)}`, `--load-extension=${path.resolve(extDir)}`, "--window-position=-3000,0"],
}) : await firefox.launchPersistentContext(profile, {
  headless: false, viewport: { width: 1400, height: 900 },
  args: ["-start-debugger-server", String(PORT)],
  firefoxUserPrefs: { "devtools.debugger.remote-enabled": true, "devtools.debugger.prompt-connection": false, "devtools.chrome.enabled": true, "xpinstall.signatures.required": false, "media.autoplay.default": 0 },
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
const done = async () => { await ctx.close(); fs.rmSync(profile, { recursive: true, force: true }); console.log(fails.length ? `\n${fails.length} FAILED` : "\nALL PASS"); process.exit(fails.length ? 1 : 0); };
const page = await ctx.newPage();
const said = [];
page.on("console", (m) => { if (/Classic Layout/.test(m.text())) { said.push(m.text()); console.log("  console:", m.text().slice(0, 200)); } });
const captcha = () => page.evaluate(() => /prove your humanity/i.test(document.body ? document.body.innerText.slice(0, 3000) : "")).catch(() => false);
const onPost = () => page.waitForFunction((post) => location.pathname.startsWith(post) && document.documentElement.classList.contains("orr-rebuilt") &&
  !!document.querySelector("#siteTable .thing.link"), POST, { timeout: 40000 }).then(() => true).catch(() => false);
const postState = () => page.evaluate(() => {
  const t = document.querySelector("#siteTable .thing.link");
  const a = t && t.querySelector("a.title");
  const v = document.querySelector("#siteTable .thing.link .expando video");
  return { url: location.href, path: location.pathname, fullname: t && t.getAttribute("data-fullname"), title: a && a.getAttribute("href"),
    perm: t && t.getAttribute("data-permalink"), video: !!v, guard: !!document.getElementById("orr-rebuild-guard") };
});

// the page to come from (also gets Reddit's first-visit browser check out of the way)
for (let i = 0; i < 2; i++) {
  await page.goto(LISTING, { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
  if (await page.waitForSelector("html.orr-rebuilt #siteTable .thing.link", { timeout: 40000 }).then(() => true).catch(() => false)) break;
  if (await captcha()) console.log("  (Reddit's CAPTCHA page)");
}
await page.waitForTimeout(1500);
const from = page.url();
// 5. (listing) its video posts' titles lead to their posts
const titles = await page.evaluate(() => Array.from(document.querySelectorAll("#siteTable > .thing.link")).filter((t) => t.querySelector(".expando-button.video") || /v\.redd\.it/.test(t.getAttribute("data-url") || "") || /\(v\.redd\.it\)/.test((t.querySelector(".domain") || {}).textContent || ""))
  .map((t) => ({ href: t.querySelector("a.title").getAttribute("href"), perm: t.getAttribute("data-permalink") })));
if (!titles.length) untested("5. a listing's video post titles — no video posts on " + LISTING);
else ok(titles.every((x) => x.href === x.perm && !/v\.redd\.it/.test(x.href)), `5. the listing's ${titles.length} video posts' titles lead to their posts ${JSON.stringify(titles.slice(0, 2))}`);

// 1. www.reddit.com/video/<id> → the post
await page.goto("https://www.reddit.com/video/" + VID, { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
let got = await onPost();
let s = await postState();
await page.screenshot({ path: path.join(outDir, "video-page.png") }).catch(() => {});
ok(got && s.video && !s.guard, `1. /video/${VID} opens its post, rebuilt, with its video (${s.path}, ${s.fullname}, video ${s.video})`);
// 5. (thread) the post's title
ok(got && s.title === s.perm && s.title && s.title.startsWith(POST), `5. the post's title leads to the post (${s.title})`);
// 2. it plays
if (CHROMIUM) untested("2. playing the video (Playwright's Chromium has no H.264)");
else if (got && s.video) {
  await page.evaluate(() => { const v = document.querySelector("#siteTable .thing.link .expando video"); v.scrollIntoView({ block: "center" }); });
  const btn = await page.$("#siteTable .thing.link .expando .orr-vplay");
  if (btn) await btn.click().catch(() => {}); else await page.evaluate(() => document.querySelector("#siteTable .thing.link .expando video").play().catch(() => {}));
  let p = null;
  for (let t = 0; t < 15000; t += 500) {
    p = await page.evaluate(() => { const v = document.querySelector("#siteTable .thing.link .expando video"); return { t: +v.currentTime.toFixed(2), paused: v.paused, audio: v.mozHasAudio === true, src: (v.currentSrc || "").slice(0, 60) }; });
    if (p.t > 1 && p.audio) break;
    await page.waitForTimeout(500);
  }
  ok(p.t > 1 && p.audio, `2. the video plays, with a sound track (t=${p.t}, audio ${p.audio}, ${p.src})`);
}
// 3. Back → the page before
await page.goBack({ waitUntil: "domcontentloaded", timeout: 30000 }).catch(() => {});
await page.waitForTimeout(2000);
ok(page.url() === from, `3. Back goes to the page before (${page.url()})`);

// 4. v.redd.it/<id> → the post
await page.goto("https://v.redd.it/" + VID, { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
got = await onPost();
s = await postState();
ok(got && s.video, `4. v.redd.it/${VID} ends up at the post (${s.path})`);

// 6. an id with no post → Reddit's page, shown
said.length = 0;
await page.goto("https://www.reddit.com/video/zzzzzzzzzzzzz", { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
await page.waitForTimeout(5000);
s = await page.evaluate(() => ({ path: location.pathname, guard: !!document.getElementById("orr-rebuild-guard"), vis: getComputedStyle(document.documentElement).visibility, rebuilt: document.documentElement.classList.contains("orr-rebuilt") }));
ok(s.path === "/video/zzzzzzzzzzzzz" && !s.guard && s.vis === "visible" && !s.rebuilt && said.some((x) => /found no post for the video|look up the video's post/.test(x)),
  `6. a video with no post: Reddit's page stays, shown, and the console says why (${JSON.stringify(s)}, ${JSON.stringify(said)})`);
await done();
