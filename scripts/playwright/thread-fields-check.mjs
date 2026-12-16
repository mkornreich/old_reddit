// What Reddit says about a thread and its comments shows the way old reddit showed it (v3.17.50).
// Logged out, real Reddit, Firefox (CHROMIUM=1: Chromium). Each thread's own page is read again
// beside the rebuilt one, and every marked comment is looked up by its id:
//  - r/AskHistorians (and a busy r/AskReddit thread): a moderator's comment (<shreddit-comment-badges distinguished-as="MODERATOR">)
//    has the green name and [M]; a comment whose score the subreddit hides (is-score-hidden, sent
//    as "1") says "score hidden"; one Reddit folds (collapsed: AutoModerator's sticky) starts
//    folded with [+]; an edited one has old reddit's "*" after its time; a name on its cake day,
//    the cake. Old reddit's box beside the thread: the day, "N points (X% upvoted)", the short link.
//  - r/IAmA: an AMA's comments come in Q&A order: "qa" is marked, "(suggested)".
//  - r/polls: an open poll lists its choices, the votes so far and when voting closes; a closed one
//    its results (each choice's count, share and bar); a poll in the subreddit's listing opens
//    from its expando button.
//   node thread-fields-check.mjs <ext-dir> <out-dir>     Exits non-zero on failure.
import "./hidden-display.mjs"; // keep browser windows off the desktop (Wayland)
import { firefox, chromium } from "playwright";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const [extDir, outDir] = process.argv.slice(2);
fs.mkdirSync(outDir, { recursive: true });
const CHROMIUM = process.env.CHROMIUM === "1";
const ADDON_ID = "old-reddit-redirect@extension.local";
const R = "https://www.reddit.com";
let PORT = 0;
const fails = [];
const ok = (cond, msg) => { if (!cond) fails.push(msg); console.log((cond ? "PASS " : "FAIL ") + msg); };
async function launch(profile) {
  PORT = 6000 + Math.floor(Math.random() * 1000);
  const ctx = CHROMIUM ? await chromium.launchPersistentContext(profile, { channel: "chromium", headless: false, viewport: { width: 1400, height: 900 },
    args: [`--disable-extensions-except=${path.resolve(extDir)}`, `--load-extension=${path.resolve(extDir)}`, "--window-position=-3000,0"] })
    : await firefox.launchPersistentContext(profile, { headless: false, viewport: { width: 1400, height: 900 }, args: ["-start-debugger-server", String(PORT)],
      firefoxUserPrefs: { "devtools.debugger.remote-enabled": true, "devtools.debugger.prompt-connection": false, "devtools.chrome.enabled": true,
        "xpinstall.signatures.required": false, "extensions.background.idle.timeout": 3600000 } });
  if (!CHROMIUM) for (let i = 0; i < 20; i++) { try { await rdpInstall(path.resolve(extDir)); break; } catch (e) { if (i === 19) throw e; await new Promise((r) => setTimeout(r, 500)); } }
  return ctx;
}
function rdp(handler, ms = 20000) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(PORT, "127.0.0.1"); let buf = Buffer.alloc(0);
    const timer = setTimeout(() => { sock.destroy(); reject(new Error("rdp timeout")); }, ms);
    const send = (o) => { const s = JSON.stringify(o); sock.write(Buffer.byteLength(s) + ":" + s); };
    sock.on("data", (d) => { buf = Buffer.concat([buf, d]); for (;;) { const c = buf.indexOf(58); if (c < 0) return; const len = parseInt(buf.subarray(0, c).toString(), 10); if (buf.length < c + 1 + len) return;
      const msg = JSON.parse(buf.subarray(c + 1, c + 1 + len).toString("utf8")); buf = buf.subarray(c + 1 + len);
      try { const r = handler(msg, send); if (r !== undefined) { clearTimeout(timer); sock.end(); resolve(r); } } catch (e) { clearTimeout(timer); sock.end(); reject(e); } } });
    sock.on("error", (e) => { clearTimeout(timer); reject(e); });
  });
}
function rdpInstall(dir) { let step = 0; return rdp((m, send) => {
  if (step === 0) { step = 1; send({ to: "root", type: "getRoot" }); }
  else if (step === 1 && m.addonsActor) { step = 2; send({ to: m.addonsActor, type: "installTemporaryAddon", addonPath: dir }); }
  else if (step === 2 && (m.addon || m.error)) { if (m.error) throw new Error(m.error); return m.addon; } }); }
// Run JS in one of the add-on's own documents (Firefox): its background page, or the Options page.
function frameEval(urlRe, js) { let step = 0; return rdp((m, send) => {
  if (step === 0) { step = 1; send({ to: "root", type: "listAddons" }); }
  else if (step === 1 && m.addons) { step = 2; send({ to: m.addons.find((a) => a.id === ADDON_ID).actor, type: "getWatcher" }); }
  else if (step === 2 && m.actor) { step = 3; send({ to: m.actor, type: "watchTargets", targetType: "frame" }); }
  else if (step === 3 && m.type === "target-available-form" && urlRe.test(m.target.url || "")) { step = 4; send({ to: m.target.consoleActor, type: "evaluateJSAsync", text: js, mapped: { await: true } }); }
  else if (step === 4 && m.type === "evaluationResult") { if (m.hasException || m.topLevelAwaitRejected) throw new Error("frameEval: " + JSON.stringify(m.exceptionMessage || "rejected")); return m.result === undefined ? null : m.result; }
  else if (m.error) throw new Error(m.error + ": " + (m.message || "")); }); }
const BG_RE = /^moz-extension:.*_generated_background_page/;
const OPT_RE = /^moz-extension:.*\/options\.html/;

let extId = null;
async function chromeExtId(ctx) {
  if (!extId) { const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent("serviceworker", { timeout: 10000 }); extId = new URL(sw.url()).host; }
  return extId;
}
// the add-on's storage, as the add-on itself sees it
async function store(ctx, area, op = "get", arg = null) {
  const js = `${CHROMIUM ? "chrome" : "browser"}.storage.${area}.${op}(${JSON.stringify(arg)}).then((x) => JSON.stringify(x == null ? null : ` +
    `Object.fromEntries(Object.entries(x).map(([k, v]) => [k, /^orrSubTheme:/.test(k) ? true : v]))))`; // (a look sums up as true: Firefox's debugging protocol hands back a long string as a handle)
  if (!CHROMIUM) return JSON.parse(await frameEval(BG_RE, js) || "null");
  const p = await ctx.newPage();
  await p.goto(`chrome-extension://${await chromeExtId(ctx)}/options.html`).catch(() => {});
  const r = await p.evaluate(js);
  await p.close();
  return JSON.parse(r || "null");
}
// The Options page, opened the way a user would; `js` runs in it ("Clear…" is confirmed).
let optPage = null;
async function options(ctx, js) {
  if (CHROMIUM) {
    if (!optPage) {
      optPage = await ctx.newPage();
      optPage.on("dialog", (d) => d.accept());
      await optPage.goto(`chrome-extension://${await chromeExtId(ctx)}/options.html`);
      await optPage.waitForTimeout(800);
    }
    const r = await optPage.evaluate(`(${js})()`);
    await optPage.waitForTimeout(2000);
    return r;
  }
  if (!optPage) {
    await frameEval(BG_RE, `browser.tabs.create({ url: browser.runtime.getURL("options.html") }).then(() => "ok")`);
    await new Promise((r) => setTimeout(r, 1500));
    optPage = true;
  }
  const r = await frameEval(OPT_RE, `window.confirm = () => true; (${js})()`);
  await new Promise((res) => setTimeout(res, 2000));
  return r;
}
const has = (o, k) => !!o && Object.prototype.hasOwnProperty.call(o, k);

const profile = fs.mkdtempSync(path.join(os.tmpdir(), "orr-fields-"));
const ctx = await launch(profile);
const page = await ctx.newPage();
for (let i = 0; i < 2; i++) { // (Reddit's first-visit check)
  await page.goto(R + "/r/AskHistorians/", { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
  if (await page.waitForSelector("html.orr-rebuilt #siteTable .thing.link", { timeout: 40000 }).then(() => true).catch(() => false)) break;
}
if (await page.evaluate(() => /Prove your humanity/i.test(document.body.innerText)).catch(() => false)) {
  console.log("NOT TESTED: Reddit showed its CAPTCHA (never solve it)"); await ctx.close(); process.exit(1);
}
const HTML_ACCEPT = "text/vnd.reddit.partial+html, text/html;q=0.9";
const get = (u) => page.evaluate(async ({ u, a }) => { try { const r = await fetch(u, { credentials: "include", headers: { Accept: a } }); return { s: r.status, t: await r.text() }; } catch (e) { return { s: 0, t: "" }; } }, { u, a: HTML_ACCEPT });
// A subreddit's posts from its listing feed: [{ href, type, ama, comments, created }]
const posts = async (sub, sort, t) => {
  const l = await get(`/svc/shreddit/community-more-posts/${sort}/?name=${sub}${t ? "&t=" + t : ""}`);
  return page.evaluate((html) => Array.from(new DOMParser().parseFromString(html, "text/html").querySelectorAll("shreddit-post[permalink]"), (p) => ({
    href: p.getAttribute("permalink"), type: p.getAttribute("post-type"), ama: p.hasAttribute("is-ama"), comments: +p.getAttribute("comment-count") || 0,
    stickied: p.hasAttribute("stickied"), created: Date.parse((p.getAttribute("created-timestamp") || "").replace(/(\.\d{3})\d+/, "$1").replace(/([+-]\d\d)(\d\d)$/, "$1:$2")) })), l.t);
};
// What a thread's own page says (read again here): per comment, the markers this check is about.
const rawThread = async (href) => {
  const r = await get(href);
  return page.evaluate((html) => {
    const doc = new DOMParser().parseFromString(html, "text/html");
    for (let i = 0; i < 25; i++) { const ts = doc.querySelectorAll("template"); if (!ts.length) break; ts.forEach((x) => x.replaceWith(x.content)); }
    const out = { id: ((doc.querySelector("shreddit-post") || { getAttribute: () => "" }).getAttribute("id") || "").slice(3),
      ratio: parseFloat((doc.querySelector("shreddit-post") || { getAttribute: () => "" }).getAttribute("upvote-ratio")),
      sort: (doc.querySelector("shreddit-comment-tree-stats[sort]") || { getAttribute: () => "" }).getAttribute("sort"),
      poll: (() => { const p = doc.querySelector("shreddit-post-poll"); if (!p) return null;
        const radios = p.querySelectorAll("faceplate-radio-input[name='poll']").length; const nums = p.querySelectorAll("faceplate-number[number]");
        return { radios, total: nums.length ? +nums[0].getAttribute("number") : null, counts: radios ? 0 : nums.length - 1 }; })(),
      mod: [], admin: [], hidden: [], collapsed: [], edited: [], cake: [] };
    doc.querySelectorAll("shreddit-comment[thingid]").forEach((c) => {
      const own = (sel) => Array.prototype.find.call(c.querySelectorAll(sel), (n) => n.closest("shreddit-comment") === c) || null;
      const id = c.getAttribute("thingid"), b = own("shreddit-comment-badges"), row = own("shreddit-comment-action-row"), meta = own("[slot='commentMeta']");
      const dAs = b ? (b.getAttribute("distinguished-as") || "").toUpperCase() : "";
      if (dAs === "MODERATOR" || (!dAs && c.hasAttribute("is-mod-distinguished"))) out.mod.push(id);
      if (dAs === "ADMIN") out.admin.push(id);
      if (row && row.hasAttribute("is-score-hidden")) out.hidden.push(id);
      if (c.hasAttribute("collapsed") && !c.hasAttribute("is-comment-deleted") && c.getAttribute("author") !== "[deleted]") out.collapsed.push(id);
      if (meta && Array.from(meta.querySelectorAll("faceplate-timeago[ts]")).some((t) => !t.closest("faceplate-tracker[noun='comment_time']") && /edited/i.test(t.parentElement.textContent))) out.edited.push(id);
      if (meta && meta.querySelector("img[src*='cake-day']")) out.cake.push(id);
    });
    return out;
  }, r.t);
};
// The rebuilt page, for the same ids.
const rendered = (raw) => page.evaluate((raw) => {
  const tl = (id) => { const t = document.getElementById("thing_" + id); return t ? { t, tl: t.querySelector(":scope > .entry > .tagline") } : null; };
  const count = (ids, test) => { let seen = 0, good = 0; const bad = []; ids.forEach((id) => { const x = tl(id); if (!x) return; seen++; if (test(x)) good++; else bad.push(id); }); return { seen, good, bad: bad.slice(0, 3) }; };
  const li = document.querySelector(".side .linkinfo");
  const menu = document.querySelector(".commentarea .menuarea");
  return {
    comments: document.querySelectorAll(".commentarea .thing.comment").length,
    mod: count(raw.mod, (x) => /\[M\]/.test((x.tl.querySelector(":scope > .userattrs") || {}).textContent || "") && x.tl.querySelector("a.author.moderator")),
    admin: count(raw.admin, (x) => /\[A\]/.test((x.tl.querySelector(":scope > .userattrs") || {}).textContent || "")),
    hidden: count(raw.hidden, (x) => (x.tl.querySelector(".score") || {}).textContent === "score hidden"),
    collapsed: count(raw.collapsed, (x) => x.t.classList.contains("collapsed") && (x.tl.querySelector("a.expand") || {}).textContent === "[+]"),
    edited: count(raw.edited, (x) => { const e = x.tl.querySelector("time.edited-timestamp"); return !!e && e.textContent === "*" && /^last edited /.test(e.title); }),
    cake: count(raw.cake, (x) => !!x.tl.querySelector(".userattrs .cakeday")),
    linkinfo: li ? { text: Array.from(li.children, (c) => c.textContent.replace(/\s+/g, " ").trim()).join(" | "), short: (li.querySelector(".shortlink input") || {}).value || "",
      shown: li.getClientRects().length > 0 } : null,
    bold: menu ? (menu.querySelector("a[style*='bold']") || {}).textContent || "" : "", suggested: !!(menu && menu.querySelector(".orr-suggested-sort")),
    poll: (() => { const p = document.querySelector("#siteTable .orr-poll"); if (!p) return null;
      return { options: p.querySelectorAll(".orr-poll-option").length, counts: p.querySelectorAll(".orr-poll-count").length, bars: p.querySelectorAll(".orr-poll-bar").length,
        meta: (p.querySelector(".orr-poll-meta") || {}).textContent || "", shown: p.getClientRects().length > 0 }; })(),
  };
}, raw);
const openThread = async (href) => {
  await page.goto(R + href, { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
  await page.waitForSelector("html.orr-rebuilt .commentarea", { timeout: 40000 }).catch(() => {});
  await page.waitForTimeout(2500);
};
const shot = async (sel, name) => {
  const box = await page.evaluate((sel) => { const e = document.querySelector(sel); if (!e) return null; e.scrollIntoView({ block: "center" });
    const r = e.getBoundingClientRect(); return { x: Math.max(0, r.left - 10), y: Math.max(0, r.top - 6), width: Math.min(1000, r.width + 20), height: Math.min(500, r.height + 12) }; }, sel);
  if (box) await page.screenshot({ path: path.join(outDir, name), clip: box }).catch(() => {});
};
const okIds = (what, r, raw) => {
  if (!raw.length) { console.log(`NOT TESTED: ${what} (none on this thread's page)`); return; }
  ok(r.seen > 0 && r.good === r.seen, `${what}: ${r.good} of ${r.seen} (${raw.length} on Reddit's page)${r.bad.length ? " — not: " + r.bad.join(", ") : ""}`);
};

// 1. r/AskHistorians: moderators, hidden scores, AutoModerator's folded sticky; edits, cake days.
// (and a busy r/AskReddit thread: edited comments, names on their cake day)
const ah = (await posts("AskHistorians", "hot")).filter((p) => !p.stickied && p.comments >= 3).slice(0, 3)
  .concat((await posts("AskReddit", "hot")).filter((p) => !p.stickied && p.comments >= 200).slice(0, 1));
const tally = { mod: [], hidden: [], collapsed: [], edited: [], cake: [], admin: [] };
let firstInfo = null;
for (const p of ah) {
  const raw = await rawThread(p.href);
  await openThread(p.href);
  const r = await rendered(raw);
  console.log(p.href, JSON.stringify({ comments: r.comments, raw: Object.fromEntries(Object.keys(tally).map((k) => [k, raw[k].length])), linkinfo: r.linkinfo }));
  for (const k of Object.keys(tally)) if (r[k].seen) tally[k].push({ r: r[k], raw: raw[k] });
  if (!firstInfo) { firstInfo = { r, raw, href: p.href }; await shot(".side .linkinfo", "linkinfo.png"); await shot(".commentarea .thing.comment > .entry", "first-comment.png"); }
}
const sum = (k) => tally[k].reduce((a, x) => ({ seen: a.seen + x.r.seen, good: a.good + x.r.good, bad: a.bad.concat(x.r.bad) }), { seen: 0, good: 0, bad: [] });
const rawAll = (k) => tally[k].flatMap((x) => x.raw);
ok(!!firstInfo && firstInfo.r.comments > 0, `threads rebuilt (${ah.length} tried; first: ${firstInfo ? firstInfo.r.comments : 0} comments)`);
okIds("a moderator's comment has the green name and [M]", sum("mod"), rawAll("mod"));
okIds("a comment whose score is hidden says \"score hidden\" (not \"1 point\")", sum("hidden"), rawAll("hidden"));
okIds("a comment Reddit folds starts folded, with [+]", sum("collapsed"), rawAll("collapsed"));
okIds("an edited comment has old reddit's * after its time", sum("edited"), rawAll("edited"));
okIds("a name on its cake day has the cake", sum("cake"), rawAll("cake"));
if (firstInfo) {
  const li = firstInfo.r.linkinfo, pct = Math.round(firstInfo.raw.ratio * 100);
  ok(!!li && li.shown && /^this post was submitted on \d+ \w{3} \d{4}/.test(li.text) && li.text.includes(`(${pct}% upvoted)`) &&
    li.short === "https://redd.it/" + firstInfo.raw.id, `old reddit's box beside the thread: "${li ? li.text : "none"}" (${pct}% upvoted on Reddit's page; ${li ? li.short : ""})`);
}

// 2. r/IAmA: an AMA comes in Q&A order — "qa (suggested)".
const amas = (await posts("IAmA", "hot")).concat(await posts("IAmA", "top", "week")).filter((p) => p.ama && p.comments >= 5);
let amaDone = false;
for (const p of amas.slice(0, 4)) {
  const raw = await rawThread(p.href);
  if (raw.sort !== "QA") { console.log(`(${p.href}: its comments come in ${raw.sort} order)`); continue; }
  await openThread(p.href);
  const r = await rendered(raw);
  ok(r.bold === "qa" && r.suggested, `an AMA (${p.href}) is marked sorted by "qa (suggested)" (marked: "${r.bold}", suggested: ${r.suggested})`);
  await shot(".commentarea .menuarea", "ama-sort.png");
  amaDone = true;
  break;
}
if (!amaDone) console.log("NOT TESTED: no r/IAmA thread in Q&A order found");

// 3. r/polls: an open poll, a closed poll, and a poll in the listing.
const fresh = (await posts("polls", "new")).filter((p) => p.type === "poll" && Date.now() - p.created < 86400e3);
const old = (await posts("polls", "top", "month")).filter((p) => p.type === "poll" && Date.now() - p.created > 8 * 86400e3);
for (const [label, list, closed] of [["an open poll", fresh, false], ["a closed poll", old, true]]) {
  const p = list[0];
  if (!p) { console.log(`NOT TESTED: ${label} (none found)`); continue; }
  const raw = await rawThread(p.href);
  await openThread(p.href);
  const r = await rendered(raw);
  const want = raw.poll ? (closed ? raw.poll.counts : raw.poll.radios) : -1;
  ok(!!r.poll && r.poll.shown && r.poll.options === want && (closed ? r.poll.counts === want && r.poll.bars === want && /voting closed/.test(r.poll.meta)
    : r.poll.counts === 0 && /voting closes in /.test(r.poll.meta) && /vote on Reddit/.test(r.poll.meta)) &&
    (raw.poll.total == null || r.poll.meta.startsWith(raw.poll.total.toLocaleString("en-US") + " vote")),
    `${label} (${p.href}) shows its ${want} choices${closed ? " with their counts" : ""}: "${r.poll ? r.poll.meta : "no poll box"}"`);
  await shot("#siteTable .orr-poll", closed ? "poll-closed.png" : "poll-open.png");
}
await page.goto(R + "/r/polls/", { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
await page.waitForSelector("html.orr-rebuilt #siteTable .thing.link", { timeout: 40000 }).catch(() => {});
await page.waitForTimeout(1500);
const listing = await page.evaluate(async () => {
  const btn = Array.from(document.querySelectorAll("#siteTable .thing.link[data-ptype='text'] .expando-button")).find((b) => b.closest(".thing").querySelector(".expando .orr-poll"));
  if (!btn) return { found: false, things: document.querySelectorAll("#siteTable .thing.link").length };
  btn.click();
  await new Promise((r) => setTimeout(r, 800));
  const p = btn.closest(".thing").querySelector(".expando .orr-poll");
  return { found: true, shown: p.getClientRects().length > 0, options: p.querySelectorAll(".orr-poll-option").length };
});
ok(listing.found && listing.shown && listing.options >= 2, `a poll in r/polls' listing opens from its expando button (${JSON.stringify(listing)})`);

await ctx.close();
fs.rmSync(profile, { recursive: true, force: true });
console.log(fails.length ? `\n${fails.length} FAILED` : "\nALL PASS");
process.exit(fails.length ? 1 : 0);
