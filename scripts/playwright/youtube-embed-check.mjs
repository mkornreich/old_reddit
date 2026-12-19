// A YouTube embed on a rebuilt Reddit page, played in a stock Firefox (e.g. your own Developer
// Edition) started normally: no WebDriver/Marionette, so navigator.webdriver stays false as in your
// own browser. (Playwright's Firefox and any WebDriver-driven one say navigator.webdriver = true,
// and YouTube then serves only the first 60 s of a video: every such run "stops at 1:00".) The
// add-on is installed over Firefox's debugging protocol, r/comics 1ymhck1's comment 19u86970i8kf7
// opened logged out (its "Run Away With Me" link, wqjLavoiQRI, is embedded from
// youtube-nocookie.com), the embed's play button clicked for real (xdotool, in this X display), and
// every 5 s the player's state read inside the YouTube frame: time, buffered, player state. Fresh,
// temporary profile (deleted afterwards). Run it under xvfb-run.
//   node youtube-embed-check.mjs <firefox-binary> <ext-dir> <out-dir>
//   FF_PRIVATE=1  permanent private browsing
//   RFP=1         privacy.resistFingerprinting on, exempting RFP_EXEMPT (default: nothing)
//   EMBED=yt      the embed switched to www.youtube.com/embed before it's played
//   POLLS=N       how many 5 s reads (default 20)
// 2026-12-19: plays to the end in Firefox 163, normal and private; with resistFingerprinting on, the
// frame is spoofed (time zone Atlantic/Reykjavik) and YouTube serves 60 s, then the player resets.
// Exempting the embed's site alone, or reddit.com alone, changes nothing: a frame is exempt only when
// its own site AND the page's site are both listed.
import "./hidden-display.mjs";
import { spawn, execFileSync } from "node:child_process";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const [ffBin, extDir, OUT] = process.argv.slice(2);
fs.mkdirSync(OUT, { recursive: true });
const PORT = 6000 + Math.floor(Math.random() * 1000);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "orr-ytr-"));
const PRIV = !!process.env.FF_PRIVATE;
const prefs = { "devtools.debugger.remote-enabled": true, "devtools.debugger.prompt-connection": false, "devtools.chrome.enabled": true, "xpinstall.signatures.required": false,
  "extensions.background.idle.timeout": 3600000, "browser.shell.checkDefaultBrowser": false, "browser.aboutwelcome.enabled": false, "browser.startup.homepage_override.mstone": "ignore",
  "app.update.disabledForTesting": true, "browser.tabs.warnOnClose": false,
  // (the first-run notices, bypassed as automated test profiles do; nothing is accepted)
  "termsofuse.bypassNotification": true, "browser.preonboarding.enabled": false, "datareporting.policy.dataSubmissionPolicyBypassNotification": true,
  ...(PRIV ? { "browser.privatebrowsing.autostart": true } : {}),
  ...(process.env.RFP ? { "privacy.resistFingerprinting": true, "privacy.resistFingerprinting.exemptedDomains": process.env.RFP_EXEMPT || "" } : {}) };
fs.writeFileSync(path.join(profile, "user.js"), Object.entries(prefs).map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});`).join("\n") + "\n");
if (PRIV) fs.writeFileSync(path.join(profile, "extension-preferences.json"), JSON.stringify({ "old-reddit-redirect@extension.local": { permissions: ["internal:privateBrowsingAllowed"], origins: [] } }));
const ff = spawn(ffBin, ["-profile", profile, "-no-remote", "-new-instance", "--start-debugger-server", String(PORT), "about:blank"], { stdio: "ignore", env: { ...process.env, MOZ_ENABLE_WAYLAND: "0" } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const shot = (name) => { try { execFileSync("import", ["-window", "root", path.join(OUT, name)]); } catch (e) {} };
const done = async (code) => { try { c && c.close(); } catch (e) {} ff.kill("SIGTERM"); await sleep(3000); try { ff.kill("SIGKILL"); } catch (e) {} fs.rmSync(profile, { recursive: true, force: true }); process.exit(code); };
function connect() {
  return new Promise((resolve, reject) => {
    const sock = net.connect(PORT, "127.0.0.1"); let buf = Buffer.alloc(0); const ls = new Set();
    sock.on("data", (d) => { buf = Buffer.concat([buf, d]); for (;;) { const i = buf.indexOf(58); if (i < 0) return; const len = parseInt(buf.subarray(0, i).toString(), 10); if (buf.length < i + 1 + len) return;
      const m = JSON.parse(buf.subarray(i + 1, i + 1 + len).toString("utf8")); buf = buf.subarray(i + 1 + len); for (const l of [...ls]) l(m); } });
    sock.once("error", reject);
    sock.once("connect", () => resolve({ send: (o) => { if (o) { const s = JSON.stringify(o); sock.write(Buffer.byteLength(s) + ":" + s); } }, on: (l) => { ls.add(l); return () => ls.delete(l); }, close: () => sock.destroy() }));
  });
}
const ask = (msg, pred, ms = 15000) => new Promise((res, rej) => { const t = setTimeout(() => { off(); rej(new Error("timeout: " + JSON.stringify(msg).slice(0, 100))); }, ms);
  const off = c.on((m) => { if (pred(m)) { clearTimeout(t); off(); res(m); } }); c.send(msg); });
let c = null;
for (let i = 0; i < 60 && !c; i++) { await sleep(500); c = await connect().catch(() => null); }
if (!c) { console.log("no debugger connection"); await done(1); }
let targets = [];
c.on((m) => {
  if (m.type === "target-available-form") targets.push(m.target);
  if (m.type === "target-destroyed-form") targets = targets.filter((t) => t.actor !== m.target.actor);
});
const rootForm = await ask({ to: "root", type: "getRoot" }, (m) => m.from === "root" && m.addonsActor);
const added = await ask({ to: rootForm.addonsActor, type: "installTemporaryAddon", addonPath: path.resolve(extDir) }, (m) => m.from === rootForm.addonsActor && (m.addon || m.error));
console.log("add-on", added.addon ? added.addon.id : "FAILED " + added.error);
let tab = null;
for (let i = 0; i < 40 && !tab; i++) { const r = await ask({ to: "root", type: "listTabs" }, (m) => m.from === "root" && m.tabs); tab = r.tabs.find((t) => t.selected) || r.tabs[0]; if (!tab) await sleep(500); }
const w = await ask({ to: tab.actor, type: "getWatcher", isServerTargetSwitchingEnabled: true, isPopupDebuggingEnabled: false }, (m) => m.from === tab.actor && m.actor);
await ask({ to: w.actor, type: "watchTargets", targetType: "frame" }, (m) => m.from === w.actor && !m.type);
const evalIn = async (pick, js) => {
  const t = targets.filter(pick).pop(); if (!t) return null;
  const first = await ask({ to: t.consoleActor, type: "evaluateJSAsync", text: js, mapped: { await: true } }, (m) => m.from === t.consoleActor && m.resultID);
  const r = await ask(null, (m) => m.type === "evaluationResult" && m.resultID === first.resultID, 20000);
  return r.hasException ? "EXC " + JSON.stringify(r.exceptionMessage) : r.result;
};
const TOP = (t) => t.isTopLevelTarget, YT = (t) => /youtube(-nocookie)?\.com\/embed\//.test(t.url || "");
const R = "https://www.reddit.com";
const go = (url) => evalIn(TOP, `location.href = ${JSON.stringify(url)}; "ok"`).catch(() => null);
const rebuilt = async (sel, ms) => { for (const until = Date.now() + ms; Date.now() < until; ) { const r = await evalIn(TOP, `!!document.querySelector(${JSON.stringify(sel)}) && document.documentElement.classList.contains("orr-rebuilt")`).catch(() => null); if (r === true) return true; await sleep(1000); } return false; };
for (let i = 0; i < 2; i++) { await go(R + "/r/comics/"); await sleep(3000); if (await rebuilt("#siteTable .thing", 40000)) break; } // (Reddit's first-visit check)
await go(R + "/r/comics/comments/1ymhck1/comment/19u86970i8kf7/"); await sleep(3000);
console.log("thread rebuilt:", await rebuilt("iframe.orr-embed", 40000));
console.log("top:", await evalIn(TOP, "JSON.stringify({ tz: Intl.DateTimeFormat().resolvedOptions().timeZone, cores: navigator.hardwareConcurrency, ua: navigator.userAgent, webdriver: navigator.webdriver, url: location.pathname, embed: (document.querySelector('iframe.orr-embed') || {}).src })"));
const ytUa = async () => console.log("in the YouTube frame:", await evalIn(YT, "JSON.stringify({ ua: navigator.userAgent, tz: Intl.DateTimeFormat().resolvedOptions().timeZone, cores: navigator.hardwareConcurrency, src: location.href.slice(0, 60) })").catch((e) => e.message));
if (process.env.EMBED === "yt") await evalIn(TOP, "(() => { const f = document.querySelector('iframe.orr-embed'); f.src = f.src.replace('www.youtube-nocookie.com', 'www.youtube.com'); return f.src; })()");
await evalIn(TOP, "document.querySelector('iframe.orr-embed').scrollIntoView({ block: 'center' }); 'ok'");
for (let i = 0; i < 40 && !targets.some(YT); i++) await sleep(500);
await sleep(4000);
await ytUa();
let started = "";
for (let i = 0; i < 4 && !started; i++) {
  const pos = JSON.parse(await evalIn(TOP, "(() => { const r = document.querySelector('iframe.orr-embed').getBoundingClientRect(); return JSON.stringify({ x: Math.round(mozInnerScreenX + r.left + r.width / 2), y: Math.round(mozInnerScreenY + r.top + r.height / 2) }); })()"));
  execFileSync("xdotool", ["mousemove", String(pos.x), String(pos.y), "click", "1"]);
  await sleep(3000);
  const st = await evalIn(YT, "(() => { const v = document.querySelector('video'); return v && !v.paused ? 'playing' : ''; })()").catch(() => "");
  console.log("click at", JSON.stringify(pos), "→", st || "not playing");
  if (st) started = st; else shot(`rdp-click${i}.png`);
}
const t0 = Date.now();
const READ = `JSON.stringify((() => { const v = document.querySelector("video"), p = document.querySelector("#movie_player"), e = document.querySelector(".ytp-error");
  return v ? { t: +v.currentTime.toFixed(1), dur: Math.round(v.duration || 0), paused: v.paused, rs: v.readyState, buf: v.buffered.length ? +v.buffered.end(v.buffered.length - 1).toFixed(1) : 0,
    ps: p && p.getPlayerState ? p.getPlayerState() : null, ad: !!document.querySelector(".ad-showing"), err: e ? e.textContent.replace(/\\s+/g, " ").trim().slice(0, 160) : "" } : { none: document.body.innerText.slice(0, 120) }; })())`;
for (let i = 0; i <= (+process.env.POLLS || 20); i++) {
  if (i) await sleep(5000);
  console.log(`${((Date.now() - t0) / 1000).toFixed(0)}s`, await evalIn(YT, READ).catch((e) => "ERR " + e.message));
  if (i === 1 || i === 14) shot(`rdp-${i * 5}s.png`);
}
await done(0);
