// Does Reddit's thread page carry the post's H.264 MP4 links (packaged-media.redd.it), and do they
// depend on its codec cookie (reddit_supported_media_codecs)? (2026-12-15: they didn't depend on
// it, but Reddit sometimes sent the page without them, to every browser.) Logged out, no add-on.
//   node packaged-media-probe.mjs [<thread>] [h264]     (default: a Firefox without H.264)
import "./hidden-display.mjs";
import { firefox } from "playwright";
const URL = process.argv[2] || "https://www.reddit.com/r/mexico/comments/1yl2zaj/";
const noH264 = process.argv[3] !== "h264";
const browser = await firefox.launch({ headless: false, firefoxUserPrefs: noH264 ? { "media.ffmpeg.enabled": false } : {} });
const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
const page = await ctx.newPage();
const count = async () => page.evaluate(async (u) => { const t = await (await fetch(u, { credentials: "include" })).text(); return { len: t.length, packaged: (t.match(/packaged-media\.redd\.it/g) || []).length }; }, URL).catch((e) => "ERR " + e.message);
for (let i = 0; i < 2; i++) await page.goto(URL, { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
await page.waitForTimeout(6000);
console.log("H.264:", await page.evaluate(() => document.createElement("video").canPlayType('video/mp4; codecs="avc1.64001F"')));
const cookies = await ctx.cookies("https://www.reddit.com");
console.log("cookies:", cookies.map((c) => c.name + (/codec|media|video/i.test(c.name) ? "=" + decodeURIComponent(c.value).slice(0, 200) : "")).join(" | "));
console.log("raw page with these cookies:", JSON.stringify(await count()));
const media = cookies.filter((c) => /codec|media/i.test(c.name));
if (media.length) {
  await ctx.clearCookies();
  await ctx.addCookies(cookies.filter((c) => !media.includes(c)));
  console.log("raw page without", media.map((c) => c.name).join(","), ":", JSON.stringify(await count()));
}
await browser.close();
