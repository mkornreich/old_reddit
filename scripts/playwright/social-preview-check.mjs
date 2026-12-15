// Bluesky and Twitter/X previews show the whole post (PR #40, dirkaw, 2026-12-14): author with
// avatar and handle, the text with its links, pictures (they open in the full-screen viewer at
// full size, the alt text as caption), a tweet's video, link cards, a quoted post, counts and
// "View on …". Logged out, Firefox (temporary add-on) or Chromium (CHROMIUM=1).
// The previews only load once you've allowed the site (an optional host permission, asked for
// by the browser's own prompt, which a test can't click), so this runs a COPY of <ext-dir>
// whose manifest grants those hosts up front. For each platform it finds a link post to it in
// the listings below, opens its preview and checks:
//  - the preview is the whole post (kind "post"): author, handle, text, "View on …" to the post;
//  - nothing in it came from anywhere else: every picture/video from the platform's own media
//    hosts over https, every link http(s), no <script>/<iframe>, no inline handlers;
//  - its pictures loaded, and clicking one opens the full-screen viewer at the full-size picture;
//  - a tweet's video, if it has one, plays (Firefox: Playwright's Chromium can't play H.264).
// Up to 4 such posts per platform; the full-screen viewer step on the first with pictures.
//   node social-preview-check.mjs <ext-dir> <out-dir> [bluesky|twitter]   Exits non-zero on failure.
import "./hidden-display.mjs"; // keep browser windows off the desktop (Wayland)
import { firefox, chromium } from "playwright";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const [extDir, outDir, only] = process.argv.slice(2);
fs.mkdirSync(outDir, { recursive: true });
const CHROMIUM = process.env.CHROMIUM === "1";
const PORT = 6000 + Math.floor(Math.random() * 1000);
const fails = [];
const ok = (cond, msg) => { if (!cond) fails.push(msg); console.log((cond ? "PASS " : "FAIL ") + msg); };

// The copy with the preview hosts granted (optional_host_permissions → host_permissions).
const granted = fs.mkdtempSync(path.join(os.tmpdir(), "orr-social-ext-"));
fs.cpSync(path.resolve(extDir), granted, { recursive: true });
const man = JSON.parse(fs.readFileSync(path.join(granted, "manifest.json"), "utf8"));
man.host_permissions = Array.from(new Set([...(man.host_permissions || []), ...(man.optional_host_permissions || [])]));
fs.writeFileSync(path.join(granted, "manifest.json"), JSON.stringify(man, null, 2));

const PLATFORMS = [
  { key: "bluesky", label: "Bluesky", domain: /^(www\.)?bsky\.app$/, media: ["cdn.bsky.app", "video.bsky.app"], view: /^https:\/\/bsky\.app\/profile\/[^/]+\/post\//,
    listings: ["https://www.reddit.com/r/BlueskySocial/new/", "https://www.reddit.com/r/bluesky/new/", "https://www.reddit.com/r/law/new/", "https://www.reddit.com/r/politics/new/", "https://www.reddit.com/r/fednews/new/"] },
  { key: "twitter", label: "Twitter/X", domain: /^((www|mobile)\.)?(x|twitter)\.com$/, media: ["pbs.twimg.com", "video.twimg.com"], view: /^https:\/\/x\.com\/\w+\/status\/\d+/,
    listings: ["https://www.reddit.com/r/soccer/new/", "https://www.reddit.com/r/nba/new/", "https://www.reddit.com/r/Twitter/new/", "https://www.reddit.com/r/elonmusk/new/", "https://www.reddit.com/r/formula1/new/"] },
].filter((p) => !only || p.key === only);

const profile = fs.mkdtempSync(path.join(os.tmpdir(), "orr-social-"));
const ctx = CHROMIUM ? await chromium.launchPersistentContext(profile, { channel: "chromium", headless: false, viewport: { width: 1400, height: 1000 },
  args: [`--disable-extensions-except=${granted}`, `--load-extension=${granted}`, "--window-position=-3000,0"] })
  : await firefox.launchPersistentContext(profile, { headless: false, viewport: { width: 1400, height: 1000 }, args: ["-start-debugger-server", String(PORT)],
    firefoxUserPrefs: { "devtools.debugger.remote-enabled": true, "devtools.debugger.prompt-connection": false, "devtools.chrome.enabled": true, "xpinstall.signatures.required": false } });
function rdpInstall(dir) { return new Promise((resolve, reject) => { const sock = net.connect(PORT, "127.0.0.1"); let buf = "", step = 0;
  const send = (o) => { const s = JSON.stringify(o); sock.write(Buffer.byteLength(s) + ":" + s); };
  sock.on("data", (d) => { buf += d.toString("utf8"); for (;;) { const c = buf.indexOf(":"); if (c < 0) return; const len = parseInt(buf.slice(0, c), 10); if (buf.length < c + 1 + len) return;
    const m = JSON.parse(buf.slice(c + 1, c + 1 + len)); buf = buf.slice(c + 1 + len);
    if (step === 0) { step = 1; send({ to: "root", type: "getRoot" }); } else if (step === 1 && m.addonsActor) { step = 2; send({ to: m.addonsActor, type: "installTemporaryAddon", addonPath: dir }); }
    else if (step === 2 && (m.addon || m.error)) { sock.end(); m.error ? reject(new Error(m.error)) : resolve(m.addon); } } });
  sock.on("error", reject); }); }
if (!CHROMIUM) for (let i = 0; i < 20; i++) { try { await rdpInstall(granted); break; } catch (e) { if (i === 19) throw e; await new Promise((r) => setTimeout(r, 500)); } }

const page = await ctx.newPage();
page.on("console", (m) => { if (/Classic Layout/.test(m.text())) console.log("console:", m.text().slice(0, 200)); });
await page.goto("https://www.reddit.com/", { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {}); // (Reddit's first-visit check)
await page.waitForSelector("html.orr-rebuilt #siteTable .thing.link", { timeout: 40000 }).catch(() => {});
await page.waitForTimeout(1500);

for (const P of PLATFORMS) {
  // a link post to the platform, in one of its listings
  let ids = [];
  for (const L of P.listings) {
    await page.goto(L, { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
    await page.waitForSelector("html.orr-rebuilt #siteTable .thing.link", { timeout: 30000 }).catch(() => {});
    await page.waitForTimeout(1500);
    ids = await page.evaluate((src) => {
      const re = new RegExp(src);
      return Array.from(document.querySelectorAll("#siteTable > .thing.link")).filter((x) => re.test(x.getAttribute("data-domain") || "") && x.querySelector(".expando-button")).slice(0, 4).map((t) => t.id);
    }, P.domain.source);
    console.log(`${P.label}: ${L} → ${ids.join(", ") || "none"}`);
    if (ids.length) break;
  }
  if (!ids.length) { console.log(`NOT TESTED: no ${P.label} link post found`); continue; }
  let sawPics = false;
  for (const id of ids) {
  await page.evaluate((i) => document.getElementById(i).scrollIntoView({ block: "start" }), id);
  await page.click(`#${id} .expando-button`);
  let S = null;
  for (let t = 0; t < 20000; t += 1000) {
    await page.waitForTimeout(1000);
    S = await page.evaluate((i) => {
      const ex = document.querySelector(`#${i} .expando`);
      const box = ex && ex.querySelector(".orr-social:not(.orr-social-quoted)");
      if (!box) return { state: ex && ex.querySelector(".orr-embed-gate") ? "gate" : ex && ex.querySelector(".orr-oembed-quote") ? "quote" : (ex && ex.innerText.slice(0, 120)) || "" };
      const imgs = Array.from(box.querySelectorAll("img"));
      return {
        state: "post",
        name: (box.querySelector(".orr-social-name") || {}).textContent || "", handle: (box.querySelector(".orr-social-handle") || {}).textContent || "",
        text: ((box.querySelector(".orr-social-text") || {}).textContent || "").slice(0, 120),
        view: (box.querySelector(".orr-social-foot .orr-oembed-link") || {}).href || "",
        pics: box.querySelectorAll(".orr-social-img").length, picsLoaded: box.querySelectorAll(".orr-social-img").length && Array.from(box.querySelectorAll(".orr-social-img")).filter((im) => im.complete && im.naturalWidth > 0).length,
        video: !!box.querySelector("video"), videoLink: !!box.querySelector(".orr-social-videolink"), card: !!box.querySelector(".orr-social-card"), quote: !!box.querySelector(".orr-social-quoted"),
        srcs: imgs.map((im) => im.getAttribute("src")).concat(Array.from(box.querySelectorAll("video, video source")).map((v) => v.getAttribute("src") || v.getAttribute("poster")).filter(Boolean)),
        hrefs: Array.from(box.querySelectorAll("a")).map((a) => a.getAttribute("href")),
        bad: box.querySelectorAll("script, iframe, object, embed, style").length + Array.from(box.querySelectorAll("*")).filter((el) => Array.from(el.attributes).some((a) => /^on/i.test(a.name))).length,
      };
    }, id);
    if (S.state === "post" && (!S.pics || S.picsLoaded === S.pics)) break;
  }
  console.log("  preview:", JSON.stringify({ ...S, srcs: S.srcs && S.srcs.length, hrefs: S.hrefs && S.hrefs.length }));
  await page.locator(`#${id}`).screenshot({ path: path.join(outDir, P.key + "-" + id + ".png") }).catch(() => {});
  if (S.state !== "post") {
    // (a deleted post, or Twitter's own service refusing: the text-only fallback or an error is fine)
    ok(S.state === "quote" || /couldn.t load/i.test(S.state), `${P.label}: ${id} isn't a whole post: Twitter's text-only fallback or "couldn't load" (${JSON.stringify(S.state)})`);
    continue;
  }
  ok(!!(S.name || S.handle) && P.view.test(S.view), `${P.label}: the whole post — ${S.name} ${S.handle}, "${S.text.slice(0, 50)}", View on → ${S.view.slice(0, 60)}`);
  const offHost = S.srcs.filter((u) => { try { const x = new URL(u); return x.protocol !== "https:" || !P.media.includes(x.hostname); } catch (e) { return true; } });
  const badLinks = S.hrefs.filter((h) => !/^https?:\/\//i.test(h || ""));
  ok(!offHost.length && !badLinks.length && !S.bad, `${P.label}: pictures/video only from ${P.media.join(", ")}, links http(s) only, no scripts or handlers (${JSON.stringify({ offHost, badLinks, bad: S.bad })})`);
  if (S.pics && !sawPics) {
    sawPics = true;
    ok(S.picsLoaded === S.pics, `${P.label}: its ${S.pics} picture(s) loaded (${S.picsLoaded})`);
    const want = await page.evaluate((i) => { const im = document.querySelector(`#${i} .orr-social-img`); return { full: im.getAttribute("data-orr-full"), alt: im.getAttribute("alt") || "" }; }, id);
    await page.click(`#${id} .orr-social-img`);
    await page.waitForSelector("#orr-lightbox", { timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(1200);
    const lb = await page.evaluate(() => { const box = document.getElementById("orr-lightbox"); const im = box && box.querySelector("img"); const c = document.getElementById("orr-lb-caption"); return box ? { src: im && im.getAttribute("src"), loaded: !!(im && im.naturalWidth), caption: c ? c.textContent.trim() : "" } : null; });
    ok(!!lb && lb.src === want.full && lb.loaded && lb.caption === want.alt.trim(), `${P.label}: clicking a picture opens the full-screen viewer at full size, alt text as caption (${JSON.stringify(lb)})`);
    await page.screenshot({ path: path.join(outDir, P.key + "-" + id + "-lightbox.png") }).catch(() => {});
    await page.keyboard.press("Escape");
    await page.waitForTimeout(300);
  }
  if (S.video && !CHROMIUM) { // (Playwright's Chromium has no H.264: Twitter's MP4s can't play in it)
    const v = await page.evaluate(async (i) => { const v = document.querySelector(`#${i} .orr-social video`); v.muted = true; try { await v.play(); } catch (e) { return "play: " + e.message; } await new Promise((r) => setTimeout(r, 2500)); return { t: v.currentTime, err: v.error && v.error.code }; }, id);
    ok(v && v.t > 0.5, `${P.label}: its video plays (${JSON.stringify(v)})`);
  }
  }
  if (!sawPics) console.log(`  NOT TESTED: none of these ${P.label} posts had pictures (the full-screen viewer)`);
}

await ctx.close();
fs.rmSync(profile, { recursive: true, force: true });
fs.rmSync(granted, { recursive: true, force: true });
console.log(fails.length ? `\n${fails.length} FAILED` : "\nALL PASS");
process.exit(fails.length ? 1 : 0);
