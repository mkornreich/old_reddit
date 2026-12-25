// TikTok's embedded player saying "Player error. An error occurred with the video player." (2026-12-24).
// The add-on's TikTok frame (embed/v2, as embedHtml makes it) on a local page, no Reddit: play it, then take
// the frame out and put it back (as closing and reopening a preview does) and play again, for about a minute,
// printing the size of the file TikTok's video servers sent each time.
// When it fails they answer 206 with a 20-byte file, "BBBBBBBBBBBBBBBBBBBB", instead of the video: from
// both servers the player tries, in Firefox and Chromium, embed/v2 and player/v1, with or without
// resistFingerprinting. It's by video, and comes and goes: 6718335390845095173 failed 16 of 16 while
// 7722646552400891167, played at the same time, was fine 8 of 8. Reloading the player didn't help within a minute.
//   node tiktok-embed-check.mjs <video id> [label]     (run it under xvfb-run)
import "./hidden-display.mjs";
import { firefox } from "playwright";
import http from "node:http";
const [ID, n = ID.slice(-5)] = process.argv.slice(2);
const fr = `<iframe style="display:block;border:0" src="https://www.tiktok.com/embed/v2/${ID}" width="640" height="360" referrerpolicy="strict-origin-when-cross-origin" allowfullscreen></iframe>`;
const srv = http.createServer((q, r) => { r.setHeader("content-type", "text/html"); r.end("<!doctype html><body style='margin:0'><div id=h>" + fr + "</div>"); });
await new Promise((r) => srv.listen(0, "127.0.0.1", r)); const b = await firefox.launch({ headless: false });
const p = await (await b.newContext({ viewport: { width: 900, height: 700 } })).newPage(); let len = [];
p.on("response", async (r) => { if (/\/video\/tos\//.test(r.url())) len.push(+((await r.allHeaders().catch(() => ({})))["content-range"] || "/0").split("/")[1]); });
await p.goto(`http://127.0.0.1:${srv.address().port}/`); const t0 = Date.now();
for (let k = 0; Date.now() - t0 < 58000; k++) {
  if (k) await p.evaluate((h) => { document.getElementById("h").innerHTML = ""; document.getElementById("h").innerHTML = h; }, fr);
  len = []; await p.waitForTimeout(4000); await p.mouse.click(320, 180); await p.waitForTimeout(4000);
  const f = p.frames().find((x) => x.url().includes(ID)); const t = f ? await f.evaluate(() => document.body.innerText.replace(/\s+/g, " ")).catch(() => "") : "";
  console.log(`${new Date().toISOString().slice(14, 19)} [${n}] ${k ? "reload " + k : "first"}:`, /Player error/.test(t) ? "PLAYER ERROR" : "plays " + ((/\d\d:\d\d\/\d\d:\d\d/.exec(t) || [t.slice(0, 60)])[0]), "file bytes", len.join(","));
}
await b.close(); srv.close();
