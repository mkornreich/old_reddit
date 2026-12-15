// Which Content-Security-Policy does Chromium get for these Reddit pages, visit by visit? (Its
// script-src decides whether the add-on's content scripts may compile WebAssembly in Chromium:
// Reddit's real pages allow none, so softvideo.mjs runs libav in softvideo-frame.html there.)
//   node csp-headers-probe.mjs <url>…
import "./hidden-display.mjs";
import { chromium } from "playwright";
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "orr-csp-"));
const ctx = await chromium.launchPersistentContext(profile, { channel: "chromium", headless: false, args: ["--window-position=-3000,0"] });
const page = await ctx.newPage();
for (const u of process.argv.slice(2)) {
  for (let i = 0; i < 2; i++) {
    const r = await page.goto(u, { waitUntil: "domcontentloaded", timeout: 45000 }).catch((e) => null);
    const csp = r ? (r.headers()["content-security-policy"] || "(none)") : "(no response)";
    console.log(`${u} visit ${i + 1}: ${r && r.status()} len ${csp.length} script-src: ${(csp.split(";").find((d) => /^\s*script-src/.test(d)) || "(none)").slice(0, 300)}`);
    await page.waitForTimeout(2500);
  }
}
await ctx.close(); fs.rmSync(profile, { recursive: true, force: true });
