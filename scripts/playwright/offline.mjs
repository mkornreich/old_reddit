// Offline check of the logged-out HTML parsers against saved Reddit HTML (no network).
// (a file with "search" in its name is a search results page / partial; one with old
//  reddit's <div class="thing"> markup is a combined r/a+b listing)
// Loads common.js + rebuild.js into a blank page and runs ORR_REBUILD's parsers.
//   node offline.mjs <repo-dir> <saved.html>...
import "./hidden-display.mjs"; // keep browser windows off the desktop (Wayland)
import { chromium } from "playwright";
import fs from "node:fs";
import path from "node:path";

const [repo, ...files] = process.argv.slice(2);
const browser = await chromium.launch({ channel: "chromium", headless: true });
const page = await browser.newPage();
await page.route("https://www.reddit.com/orr-offline", (r) => r.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><html><head></head><body></body></html>" }));
await page.goto("https://www.reddit.com/orr-offline");
await page.addScriptTag({ content: "globalThis.chrome = { runtime: { getURL: (p) => p, sendMessage: () => Promise.resolve() }, storage: { local: { get: (k, cb) => cb && cb({}), set: () => {} }, sync: { get: (k, cb) => cb && cb({}), set: () => {} }, onChanged: { addListener: () => {} } } };" });
for (const f of ["common.js", "rebuild.js"]) await page.addScriptTag({ content: fs.readFileSync(path.join(repo, f), "utf8") });
let fail = 0;
const check = (name, ok, info) => { console.log((ok ? "PASS " : "FAIL ") + name + (info ? "  " + info : "")); if (!ok) fail++; };
const isSearch = (x) => /search/.test(path.basename(x));
// old reddit's own server-rendered listing (Reddit still serves combined r/a+b that way)
const isOldListing = (x) => /<div class="[^"]*\bthing\b[^"]*"[^>]*data-fullname="t3_/.test(fs.readFileSync(x, "utf8"));
for (const f of files.filter((x) => !/right_rail|hover_card/.test(path.basename(x)) && !isSearch(x) && !isOldListing(x))) {
  const html = fs.readFileSync(f, "utf8");
  const r = await page.evaluate((html) => {
    const R = globalThis.ORR_REBUILD;
    const doc = R.parseHtmlDoc(html);
    const posts = Array.from(doc.querySelectorAll("shreddit-post")).map(R.postFromShreddit).filter(Boolean);
    const linkId = posts[0] ? posts[0].name : "";
    const tree = R.commentsFromHtml(doc, linkId);
    let t1 = 0, more = 0, orphans = 0, maxDepth = 0;
    const walk = (kids, depth) => kids.forEach((c) => {
      if (c.kind === "more") { more++; return; }
      t1++; maxDepth = Math.max(maxDepth, depth);
      if (depth === 0 && c.data.parent_id !== linkId) orphans++;
      walk(c.data.replies.data.children, depth + 1);
    });
    walk(tree, 0);
    const html0 = tree[0] && tree[0].data ? tree[0].data.body_html || "" : "";
    return {
      posts: posts.length,
      first: posts[0] && { title: posts[0].title.slice(0, 50), score: posts[0].score, n: posts[0].num_comments, created: posts[0].created_utc, self: posts[0].is_self, hint: posts[0].post_hint || "", gallery: !!posts[0].is_gallery, video: !!posts[0].is_video, flair: posts[0].link_flair_text || "", thumb: (posts[0].thumbnail || "").slice(0, 60), selftext: (posts[0].selftext_html || "").slice(0, 80) },
      types: posts.reduce((a, p) => { const k = p.is_gallery ? "gallery" : p.is_video ? "video" : p.post_hint === "image" ? "image" : p.is_self ? "text" : "link"; a[k] = (a[k] || 0) + 1; return a; }, {}),
      badDates: posts.filter((p) => !(p.created_utc > 1.1e9)).length,
      multiNoBody: Array.from(doc.querySelectorAll("shreddit-post[post-type='multi_media']")).map(R.postFromShreddit).filter((p) => !p.is_self || (!p.selftext_html && (() => { const b = doc.getElementById(p.name + "-post-rtjson-content"); return b && (b.textContent.trim() || b.querySelector("img")); })())).length,
      emptyBodies: posts.filter((p) => p.selftext_html && !/<img\b/i.test(p.selftext_html) && !p.selftext_html.replace(/<[^>]*>|&nbsp;|\s/g, "")).length,
      mediaTextDropped: posts.filter((p) => !p.is_self && p.selftext_html && (() => { const ex = R.postExpando(p); return !ex || !/class="md"/.test(ex.html); })()).length,
      mediaWithText: posts.filter((p) => !p.is_self && p.selftext_html).length,
      awardImages: posts.filter((p) => p.preview && /snoovatar|snoo_assets/.test(JSON.stringify(p.preview))).length,
      // a feed's media post without text is marked "text may be unsent" (fetched when its preview opens);
      // never a text post, one that has its text, or a post on its own thread page
      textUnsent: posts.filter((p) => p.orr_text_unsent).length,
      textUnsentBad: Array.from(doc.querySelectorAll("shreddit-post")).map((el) => [el, R.postFromShreddit(el)]).filter(([el, p]) => p && p.orr_text_unsent &&
        (p.is_self || p.selftext_html || el.getAttribute("view-context") === "CommentsPage" || !(p.post_hint === "image" || p.is_gallery || p.is_video))).length,
      textCheckAttr: posts.filter((p) => p.orr_text_unsent).every((p) => /data-orr-textcheck="1"/.test(R.buildItem(p, { expandoButton: true }))),
      // a gallery's captions (<gallery-caption image-caption="…">, one per picture) come through, and
      // the first one shows under the gallery
      galleryCaps: (() => { let n = 0, bad = 0; doc.querySelectorAll("shreddit-post").forEach((el) => {
        const caps = Array.from(el.querySelectorAll("gallery-carousel li[slot^='page-']")).map((li) => { const c = li.querySelector("gallery-caption"); return (c && c.getAttribute("image-caption")) || ""; });
        if (!caps.some(Boolean)) return;
        n++;
        const p = R.postFromShreddit(el), items = (p && p.gallery_data && p.gallery_data.items) || [], ex = p && R.postExpando(p);
        if (items.map((i) => i.caption || "").join("\n") !== caps.join("\n") || !ex || !ex.html.includes('class="orr-gcaption"') || !ex.html.includes(R.esc(caps.find(Boolean).trim()))) bad++;
      }); return { n, bad }; })(),
      t1, more, orphans, maxDepth,
      bodySample: html0.slice(0, 120),
      bodyUnsafe: /<script|on\w+=|javascript:/i.test(tree.map((c) => (c.data && c.data.body_html) || "").join("")),
      builtOk: (() => { try { return R.buildCommentTree(tree, linkId, Date.now()).length > 0 || !tree.length; } catch (e) { return String(e); } })(),
      itemOk: (() => { try { return posts.every((p) => R.buildItem(p, { expandoButton: true }).length > 0); } catch (e) { return String(e); } })(),
    };
  }, html);
  console.log("\n== " + path.basename(f));
  console.log(JSON.stringify(r));
  check("parses posts", r.posts > 0);
  check("dates parse", r.badDates === 0, "bad=" + r.badDates);
  check("no award icon as post image", r.awardImages === 0);
  check("builders accept parsed data", r.itemOk === true && r.builtOk === true, r.itemOk + "/" + r.builtOk);
  check("comment bodies sanitized", !r.bodyUnsafe);
  check("multi_media posts are self posts with their body", r.multiNoBody === 0);
  check("no empty post body (no empty expando)", r.emptyBodies === 0, "empty=" + r.emptyBodies);
  check("a media post's own text is shown with its media", r.mediaTextDropped === 0, r.mediaWithText + " media post(s) with text");
  check("only a feed's text-less media posts wait for their text", r.textUnsentBad === 0 && r.textCheckAttr, r.textUnsent + " marked");
  if (r.galleryCaps.n) check("a gallery's picture captions are kept and shown", r.galleryCaps.bad === 0, r.galleryCaps.n + " gallery post(s) with captions, " + r.galleryCaps.bad + " wrong");
}
const sanit = await page.evaluate(() => {
  const R = globalThis.ORR_REBUILD;
  const d = new DOMParser().parseFromString('<div id=x><p onclick="alert(1)">hi <a href="javascript:alert(1)">j</a> <a href="https://e.com/" style="x">ok</a><img src="http://x/a.png" onerror="alert(1)"><img src="https://i.redd.it/a.png" onerror="z"><script>alert(1)</script><span class="md-spoiler-text evil">s</span><faceplate-x><b>kept</b></faceplate-x>' +
    '<object data="x.swf" type="application/x-shockwave-flash"><a href="https://e.com/o">in object</a></object></p></div>', "text/html");
  return R.cleanMd(d.getElementById("x"));
});
console.log("\ncleanMd:", sanit);
check("cleanMd strips handlers/js/script/http img", !/onclick|onerror|javascript:|<script|http:\/\/x|style=|evil/.test(sanit) && /<b>kept<\/b>/.test(sanit) && /https:\/\/i\.redd\.it\/a\.png/.test(sanit));
check("cleanMd keeps a link nested in <object> (feeds' text), not the object", /<a href="https:\/\/e\.com\/o">in object<\/a>/.test(sanit) && !/<object|swf|data=/.test(sanit), sanit);
// Logged in, a gallery's captions come in its JSON (gallery_data.items[].caption, outbound_url): the first
// picture's shows under the gallery, escaped, with its link (http(s) only, shown as its site).
const gcap = await page.evaluate(() => {
  const R = globalThis.ORR_REBUILD;
  const media = { a: { s: { u: "https://i.redd.it/a.png", x: 10, y: 10 } }, b: { s: { u: "https://i.redd.it/b.png", x: 10, y: 10 } } };
  const d = { is_gallery: true, media_metadata: media, gallery_data: { items: [
    { media_id: "a", caption: 'First <b>"one"</b> & co', outbound_url: "https://www.example.com/path?q=1" },
    { media_id: "b", caption: "", outbound_url: "javascript:alert(1)" }] } };
  const plain = { is_gallery: true, media_metadata: media, gallery_data: { items: [{ media_id: "a" }, { media_id: "b" }] } };
  return { html: R.postExpando(d).html, plain: R.postExpando(plain).html };
});
check("gallery (JSON): the first caption and its link show under it, escaped; no javascript: link; nothing when there are no captions",
  /class="orr-gcaption"[^>]*><span class="orr-gcaption-text">First &lt;b&gt;&quot;one&quot;&lt;\/b&gt; &amp; co<\/span> <a class="orr-gcaption-link" href="https:\/\/www\.example\.com\/path\?q=1"[^>]*>example\.com<\/a>/.test(gcap.html) &&
  /alt="First &lt;b&gt;/.test(gcap.html) && !/javascript:alert/.test(gcap.html) && !/orr-gcaption/.test(gcap.plain), gcap.html.slice(0, 400));
// Logged in, an interactive app post (Devvit) comes in the JSON as a text post: the app's text
// fallback plus Reddit's "not supported on old Reddit" notice. Its preview is fetched from the
// post's page when it opens (where the app is); a text post that merely quotes the notice in a
// link post's text, or any other text post, keeps its own text.
const appj = await page.evaluate(() => {
  const R = globalThis.ORR_REBUILD;
  const base = { name: "t3_ap", id: "ap", title: "t", author: "a", subreddit: "s", created_utc: 1.7e9, permalink: "/r/s/comments/ap/t/", url: "https://www.reddit.com/r/s/comments/ap/t/", score: 1, is_self: true };
  const notice = '<div class="md"><p>Pick one!</p>\n<p>This post contains content not supported on old Reddit. <a href="https://www.reddit.com/r/s/comments/ap/t/">Click here to view the full post</a></p></div>';
  return {
    app: R.buildItem(Object.assign({}, base, { selftext_html: notice }), { expandoButton: true }),
    page: R.buildItem(Object.assign({}, base, { selftext_html: notice }), { expandText: true }),
    text: R.buildItem(Object.assign({}, base, { selftext_html: '<div class="md"><p>Just text.</p></div>' }), { expandoButton: true }),
    link: R.buildItem(Object.assign({}, base, { is_self: false, url: "https://e.com/a", domain: "e.com", selftext_html: notice }), { expandoButton: true }),
  };
});
check("app post (JSON, logged in): fetched from its page when opened, not Reddit's notice; other posts keep their text",
  /data-orr-lazyexp="1"/.test(appj.app) && !/not supported on old Reddit/.test(appj.app) && /expando-button[^"]*selftext/.test(appj.app) &&
  /data-orr-lazyexp="1"/.test(appj.page) && !/not supported on old Reddit/.test(appj.page) &&
  !/data-orr-lazyexp/.test(appj.text) && /Just text\./.test(appj.text) && !/data-orr-lazyexp/.test(appj.link),
  JSON.stringify({ app: appj.app.slice(0, 200), text: appj.text.slice(0, 120) }));
// A comment that links to a picture shows it once, however often the page scans for picture links
// (2026-12-15, r/AskReddit: the picture's own download button ⤓ links to the same picture, and the
// scan, run again as comments load, showed it a second time inside the first).
const dup = await page.evaluate(() => {
  const R = globalThis.ORR_REBUILD;
  const box = document.createElement("div");
  box.className = "usertext-body";
  box.innerHTML = '<div class="md"><p><a href="https://external-preview.redd.it/Abc.gif?format=png8&amp;s=1">I\'m not Xena...</a></p></div>';
  document.body.appendChild(box);
  R.inlineImages(box); R.addDownloadButtons(box); R.inlineImages(box); R.addDownloadButtons(box); R.inlineImages(box);
  const n = box.querySelectorAll("img").length, dl = box.querySelectorAll("a.orr-dl").length;
  box.remove();
  return { n, dl };
});
check("a comment linking to a picture shows it once, with one download button, after repeated scans", dup.n === 1 && dup.dl === 1, JSON.stringify(dup));
// A subreddit's name as a key (per-subreddit rules, favorites): a combined r/a+b in alphabetical
// order, since Reddit sends r/technology+hardware to r/hardware+technology.
const nk = await page.evaluate(() => { const R = globalThis.ORR_REBUILD; return [R.nameKey("Technology+Hardware"), R.nameKey("hardware+technology"), R.nameKey("AskReddit"), R.nameKey("b+a+c")]; });
check("a combined listing's name: the same key either way round", nk[0] === "hardware+technology" && nk[1] === nk[0] && nk[2] === "askreddit" && nk[3] === "a+b+c", JSON.stringify(nk));
// Spoilers / screen-reader text / sidebar headings
const extra = await page.evaluate(() => {
  const R = globalThis.ORR_REBUILD;
  const d = new DOMParser().parseFromString('<div id=x><p>a <spoiler-text>secret</spoiler-text> <faceplate-screen-reader-content>hidden</faceplate-screen-reader-content></p><h2>Rule</h2></div>', "text/html");
  return { normal: R.cleanMd(d.getElementById("x")), side: R.cleanMd(d.getElementById("x"), { headingsAsStrong: true }) };
});
check("cleanMd spoiler-text → md-spoiler-text, drops screen-reader text", /<span class="md-spoiler-text">secret<\/span>/.test(extra.normal) && !/hidden/.test(extra.normal) && /<h2>Rule<\/h2>/.test(extra.normal), extra.normal);
check("cleanMd headingsAsStrong", /<strong>Rule<\/strong>/.test(extra.side), extra.side);
// Optional fixtures, matched by file name: *right_rail* (sidebar), *_r_<sub>_.html (stickies), *type-video* (muxed MP4),
// *hover_card* (logged-out hover cards; "doesnotexist" in the name = expect null)
for (const f of files) {
  const html = fs.readFileSync(f, "utf8");
  const base = path.basename(f);
  if (/right_rail/.test(base)) {
    const r = await page.evaluate((html) => {
      const R = globalThis.ORR_REBUILD;
      const rail = R.railFromHtml(R.parseHtmlDoc(html));
      return rail && { name: rail.name, visitors: rail.weeklyVisitors, titles: rail.sections.map((s) => s.title), rulesLen: (rail.sections.find((s) => /rules/i.test(s.title)) || { html: "" }).html.length,
        unsafe: /<script|on\w+=|javascript:/i.test(JSON.stringify(rail)), built: R.buildRailSidebar(rail).length, apps: rail.sections.some((s) => /installed apps/i.test(s.title)) };
    }, html);
    console.log("\n== " + base + "\n" + JSON.stringify(r));
    check("rail parses header + rules", !!r && !!r.name && r.visitors > 0 && r.rulesLen > 100, r && r.titles.join(" | "));
    check("rail drops Installed Apps, sanitized", !!r && !r.apps && !r.unsafe && r.built > 0);
  }
  if (/_r_[A-Za-z0-9_]+_\.html$/.test(base)) {
    const s = await page.evaluate((html) => { const R = globalThis.ORR_REBUILD; return R.stickiesFromHtml(R.parseHtmlDoc(html)).map((d) => ({ name: d.name, title: d.title.slice(0, 40), score: d.score, n: d.num_comments, sticky: d.stickied, item: R.buildItem(d, {}).includes("stickied-tagline") })); }, html);
    console.log("\n== " + base + " stickies " + JSON.stringify(s));
    check("stickies parse + render as announcements", s.every((d) => /^t3_/.test(d.name) && d.title && d.sticky && d.item));
  }
  if (/hover_card/.test(base)) {
    const h = await page.evaluate(([html, isUser]) => { const R = globalThis.ORR_REBUILD; const doc = R.parseHtmlDoc(html); return isUser ? R.userHoverFromHtml(doc) : R.subHoverFromHtml(doc); }, [html, /user_hover_card/.test(base)]);
    console.log("\n== " + base + " hover " + JSON.stringify(h));
    if (/doesnotexist/.test(base)) check("hover card: missing user/sub → null", h === null);
    else if (/user_hover_card/.test(base)) check("user hover card: karma + cake day", !!h && h.postKarma > 0 && h.commentKarma > 0 && h.created > 1e9 && !!h.name);
    else check("sub hover card: weekly visitors + description", !!h && h.weeklyVisitors > 0 && h.weeklyContributions > 0 && h.description.length > 5 && !!h.name);
  }
  if (/type-video/.test(base)) {
    const v = await page.evaluate((html) => {
      const R = globalThis.ORR_REBUILD;
      const posts = Array.from(R.parseHtmlDoc(html).querySelectorAll("shreddit-post")).map(R.postFromShreddit);
      return posts.map((p) => ({ url: p.media && p.media.reddit_video.fallback_url.slice(0, 60), h: p.media && p.media.reddit_video.height, exp: R.postExpando(p) }))
        .map((x) => ({ url: x.url, h: x.h, type: x.exp && x.exp.type, dash: x.exp && /data-dash-url/.test(x.exp.html) }));
    }, html);
    console.log("\n== " + base + " video " + JSON.stringify(v));
    check("video uses packaged MP4 (≤720p, no dash)", v.every((x) => /^https:\/\/packaged-media\.redd\.it\//.test(x.url) && x.h <= 720 && x.type === "video" && !x.dash));
  }
}
// Logged-in markup + the comment editor's live markdown preview (issues #1/#11)
const li = await page.evaluate(() => {
  const R = globalThis.ORR_REBUILD;
  const mdCases = [
    "**bold** *it* ~~del~~ super^script ^(two words) >!secret!< `a<b>`",
    "[ok](https://e.com/?a=1&b=2) [rel](/r/pics) [bad](javascript:alert(1)) [bad2](data:text/html,x) r/pics u/spez https://x.com/y.",
    "<script>alert(1)</script> <img src=x onerror=alert(1)> \" onmouseover=\"x &amp; &lt;b&gt;",
    "> quote **q**\n\n* one\n* two\n  * nested\n\n1. a\n2. b",
    "# H\n\n---\n\n    code <b>\n\n```\nfence <i>\n```",
    "| a | b |\n|:--|--:|\n| 1 | **2** |",
    "[x](https://e.com\" onclick=\"alert(1))  [y](javascript&#58;alert(1)) [z](  JaVaScRiPt:alert(1))",
  ];
  const ALLOWED = /^(P|BR|HR|A|EM|STRONG|DEL|SUP|CODE|PRE|BLOCKQUOTE|UL|OL|LI|H[1-6]|TABLE|THEAD|TBODY|TR|TH|TD|SPAN)$/;
  const out = mdCases.map((c) => R.mdPreview(c));
  const unsafe = out.filter((h) => {
    const d = new DOMParser().parseFromString("<div>" + h + "</div>", "text/html");
    return Array.from(d.body.querySelectorAll("*")).slice(1).some((el) =>
      !ALLOWED.test(el.tagName) ||
      Array.from(el.attributes).some((a) => /^on/i.test(a.name) || a.name === "style" || a.name === "src") ||
      (el.tagName === "A" && !/^(https?:\/\/|\/(?!\/))/i.test(el.getAttribute("href") || "")));
  });
  const item = (d) => R.buildItem(Object.assign({ name: "t3_a", id: "a", title: "t", author: "x", subreddit: "s", score: 10, num_comments: 1, created_utc: 1.7e9, permalink: "/r/s/comments/a/t/", url: "/r/s/comments/a/t/", is_self: true }, d), {});
  const comment = (d) => R.buildComment(Object.assign({ name: "t1_c", author: "y", score: 5, created_utc: 1.7e9, body_html: "<div class=\"md\"><p>hi</p></div>", permalink: "/r/s/comments/a/t/c/", subreddit: "s" }, d), {});
  const msg = R.buildMessage({ name: "t1_m", was_comment: true, new: true, type: "comment_reply", author: "z", subreddit: "s", link_title: "T", context: "/r/s/comments/a/t/m/?context=3", body_html: "<div class=\"md\"><p>r</p></div>", created_utc: 1.7e9, num_comments: 4, score: 2 }, {});
  const page = R.buildMessagesPage({ where: "unread", basePath: "/message/unread" }, { data: { children: [] } }, {});
  return {
    md: out, unsafe: unsafe.length,
    nested: /<ul><li>one<\/li><li>two<ul><li>nested<\/li><\/ul><\/li><\/ul>/.test(out[3]),
    upvoted: /class="midcol likes"[^]*class="arrow upmod"/.test(item({ likes: true })) && /class="entry likes"/.test(item({ likes: true })),
    downvoted: /class="arrow downmod"/.test(comment({ likes: false })) && /class="score dislikes"/.test(comment({ likes: false })),
    unvoted: /class="midcol unvoted"/.test(item({ likes: null })) && !/login-required/.test(item({})),
    savedHidden: />unsave</.test(item({ saved: true })) && />unhide</.test(item({ hidden: true })) && />save</.test(item({})),
    lockedNoReply: !/orr-reply/.test(comment({ locked: true })) && /orr-reply/.test(comment({})),
    linkNoEdit: !/orr-edit/.test(item({ is_self: false })) && /orr-edit/.test(item({ is_self: true })),
    archivedPage: /archived post/.test(R.buildCommentsBody([{ data: { children: [{ kind: "t3", data: { name: "t3_a", title: "t", archived: true, subreddit: "s", permalink: "/r/s/comments/a/t/" } }] } }, { data: { children: [] } }]).inner),
    topForm: /orr-topform/.test(R.buildCommentsBody([{ data: { children: [{ kind: "t3", data: { name: "t3_a", title: "t", subreddit: "s", permalink: "/r/s/comments/a/t/" } }] } }, { data: { children: [] } }]).inner),
    ownTabs: /saved/.test(R.userTabmenuHtml({ name: "Me", section: "overview" }, "me")) && !/saved/.test(R.userTabmenuHtml({ name: "other", section: "overview" }, "me")),
    sidebarJoin: /subscribe-button[^]*option add active/.test(R.buildSidebar({ data: { name: "t5_x", display_name: "s", subscribers: 3, user_is_subscriber: false } }, null)) &&
      /option remove active/.test(R.buildSidebar({ data: { name: "t5_x", display_name: "s", subscribers: 3, user_is_subscriber: true } }, null)),
    message: /thing message new was-comment/.test(msg) && /href="\/r\/s\/comments\/a\/t\/m\/\?context=3"/.test(msg) && /full comments \(4\)/.test(msg) && />mark read</.test(msg) && /orr-msg-reply/.test(msg),
    msgPage: /tabmenu[^]*class="selected"><a class="choice" href="\/message\/unread\/">unread/.test(page.inner),
    commentBlock: (R.commentBlock({ data: { display_name: "x", user_is_banned: true } }) || {}).code === "banned" &&
      (R.commentBlock({ data: { display_name: "x", restrict_commenting: true } }) || {}).code === "restricted" &&
      R.commentBlock({ data: { display_name: "x", restrict_commenting: true, user_is_contributor: true } }) === null &&
      R.commentBlock({ data: { display_name: "x", user_is_banned: false } }) === null && R.commentBlock(null) === null,
  };
});
li.md.forEach((h, i) => console.log("md" + i + ": " + h));
check("markdown preview never emits handlers / script URLs / unknown tags", li.unsafe === 0, "unsafe=" + li.unsafe);
check("markdown preview: nested list", li.nested);
["upvoted", "downvoted", "unvoted", "savedHidden", "lockedNoReply", "linkNoEdit", "archivedPage", "topForm", "ownTabs", "sidebarJoin", "message", "msgPage", "commentBlock"]
  .forEach((k) => check("logged-in markup: " + k, li[k] === true));
// A video uploaded into a comment (r/mit 1vbuvby, 2026-11-28): logged out, Reddit sends the
// player with a <template slot="error"> beside it — its "Sorry, something went wrong when
// loading this video.", a blurred poster and "View in app" came out under the working video.
// Logged in, the comment is a link to reddit.com/link/<comment>/video/<id>/player.
await page.route("https://v.redd.it/**", (r) => r.abort());
const cvid = await page.evaluate(() => {
  const R = globalThis.ORR_REBUILD;
  const poster = "https://cf.preview.redd.it/388hingdengh1.jpg?vthumb=1&amp;s=x";
  const doc = R.parseHtmlDoc('<div id="tree"><shreddit-comment thingid="t1_p0yzyvz" author="a" score="1" permalink="/r/mit/comments/1vbuvby/x/p0yzyvz/">' +
    '<div slot="comment"><div id="t1_p0yzyvz-post-rtjson-content"><figure class="rte-media"><div class="rte-video-placeholder"><div>' +
    '<shreddit-async-loader bundleName="shreddit_player_loader"><shreddit-player src="https://v.redd.it/link/1vbuvby/asset/388hingdengh1/HLSPlaylist.m3u8?f=sd&amp;v=1" poster="' + poster + '">' +
    '<source src="https://v.redd.it/link/1vbuvby/asset/388hingdengh1/HLSPlaylist.m3u8" type="application/vnd.apple.mpegURL"><img alt="media poster" src="' + poster + '" slot="poster"></shreddit-player>' +
    '<template slot="error"><div><img alt="Media error" src="' + poster + '"><p>Sorry, something went wrong when loading this video.</p>' +
    '<a href="https://reddit.onelink.me/MRHZ?af_sub4=rmp_fail">View in app</a></div></template></shreddit-async-loader></div></div></figure></div></div>' +
    '<template><shreddit-comment thingid="t1_b" author="b" score="2"><div slot="comment"><p>a reply</p></div></shreddit-comment></template>' +
    "</shreddit-comment></div>");
  const tree = R.commentsFromHtml(doc, "t3_1vbuvby");
  const area = document.createElement("div");
  area.className = "commentarea";
  area.innerHTML = '<div class="md"><p><a href="https://reddit.com/link/p0yzyvz/video/388hingdengh1/player">https://reddit.com/link/p0yzyvz/video/388hingdengh1/player</a> ' +
    '<a href="https://www.reddit.com/r/mit/comments/1vbuvby/x/">a thread</a></p></div>';
  document.body.appendChild(area);
  R.expandCommentMedia(document);
  const marked = Array.from(area.querySelectorAll("a")).map((a) => a.dataset.orrMedia || "");
  area.remove();
  return { body: tree[0] && tree[0].data.body_html, reply: tree[0] && tree[0].data.replies.data.children.map((c) => c.data.body_html), marked };
});
console.log("\ncomment video:", JSON.stringify(cvid));
check("a comment's video: just its link (played inline), not Reddit's error text, poster copy or app link",
  /<a href="https:\/\/v\.redd\.it\/388hingdengh1">/.test(cvid.body) && !/went wrong|View in app|onelink|<img/i.test(cvid.body) && /a reply/.test(String(cvid.reply)), cvid.body);
check("logged in, a comment's video link plays inline (other reddit links stay links)", JSON.stringify(cvid.marked) === JSON.stringify(["1", ""]), JSON.stringify(cvid.marked));
// A comment link's preview carries its own link to the same post ("open on Bluesky instead";
// once allowed, the card's "View on Bluesky"). The comment-link scan runs again over the page
// after every load and used to preview that link too: a preview inside the preview, one level
// deeper per load (issue #35, r/spacex's Starship thread: 9 previews became 532).
const nest = await page.evaluate(() => {
  const R = globalThis.ORR_REBUILD;
  const area = document.createElement("div");
  area.className = "commentarea";
  area.innerHTML = '<div class="md"><p><a href="https://bsky.app/profile/nasaspaceflight.com/post/3abc">NSF</a> ' +
    '<a href="https://x.com/someone/status/123">ViX</a> <a href="https://imgur.com/a/AbC12">album</a></p></div>';
  document.body.appendChild(area);
  const counts = [];
  for (let i = 0; i < 3; i++) { R.expandCommentMedia(document); counts.push(area.querySelectorAll(".orr-inline-media").length); }
  // previews allowed: the gate becomes a card with its own "View on Bluesky ↗" link
  const gate = area.querySelector(".orr-inline-media .orr-embed-gate");
  const card = document.createElement("div");
  card.className = "expando-container orr-oembed orr-oembed-quote";
  card.innerHTML = '<div class="orr-oembed-text">post</div><a class="orr-oembed-link" href="https://bsky.app/profile/nasaspaceflight.com/post/3abc">View on Bluesky ↗</a>';
  gate.replaceWith(card);
  for (let i = 0; i < 2; i++) { R.expandCommentMedia(document); counts.push(area.querySelectorAll(".orr-inline-media").length); }
  const nested = area.querySelectorAll(".orr-inline-media .orr-inline-media").length;
  area.remove();
  return { counts, nested };
});
console.log("\npreview nesting:", JSON.stringify(nest));
check("a comment link's preview is never previewed again inside itself (gate or card, scanned again after loads)",
  JSON.stringify(nest.counts) === JSON.stringify([3, 3, 3, 3, 3]) && nest.nested === 0, JSON.stringify(nest));
// Email addresses: Reddit's own mailto: links survive cleanMd (they used to lose their href —
// blue text that went nowhere), plain-text addresses get linked, the preview links them too.
const mail = await page.evaluate(() => {
  const R = globalThis.ORR_REBUILD;
  const d = new DOMParser().parseFromString('<div id=x><p><a href="mailto:security@namecheap.com" target="_blank">security@namecheap.com</a> ' +
    '<a href="javascript:alert(1)">j</a> <a href="mailto:&lt;script&gt;@x">bad</a> <a href="mailto:nobody">noat</a></p></div>', "text/html");
  const cleaned = R.cleanMd(d.getElementById("x"));
  const md = document.createElement("div");
  md.className = "md";
  md.innerHTML = '<p>write to a.b+c@ex-ample.co.uk, or <a href="https://e.com">x@y.com</a> or <code>e@f.com</code>; not foo@bar or @name</p>';
  document.body.appendChild(md);
  R.linkifyEmails(document.body);
  R.linkifyEmails(document.body); // twice: idempotent
  const links = Array.from(md.querySelectorAll("a")).map((a) => a.getAttribute("href"));
  md.remove();
  return { cleaned, links, preview: R.mdPreview("mail me@x.com or [support](mailto:help@y.org) not a@b") };
});
console.log("\nmail:", JSON.stringify(mail));
check("cleanMd keeps mailto: links, still drops script / malformed ones",
  /<a href="mailto:security@namecheap.com">security@namecheap.com<\/a>/.test(mail.cleaned) && !/javascript:|script|mailto:nobody/.test(mail.cleaned));
check("plain-text emails become mailto: links (not inside links / code)",
  JSON.stringify(mail.links) === JSON.stringify(["mailto:a.b+c@ex-ample.co.uk", "https://e.com"]), JSON.stringify(mail.links));
check("comment preview links emails", /<a href="mailto:me@x.com">me@x.com<\/a>/.test(mail.preview) && /<a href="mailto:help@y.org"[^>]*>support<\/a>/.test(mail.preview) && !/mailto:a@b/.test(mail.preview), mail.preview);
for (const f of files.filter((x) => /mailto:/.test(fs.readFileSync(x, "utf8")) && !/right_rail|hover_card/.test(path.basename(x)))) {
  const n = await page.evaluate((html) => {
    const R = globalThis.ORR_REBUILD;
    const doc = R.parseHtmlDoc(html);
    const posts = Array.from(doc.querySelectorAll("shreddit-post")).map(R.postFromShreddit).filter(Boolean);
    const tree = R.commentsFromHtml(doc, posts[0] ? posts[0].name : "");
    const all = JSON.stringify([tree, posts.map((p) => p.selftext_html || "")]); // (a feed: any post's text)
    return { src: (html.match(/href="mailto:[^"]+"/g) || []).length, kept: (all.match(/href=\\"mailto:[^"\\]+\\"/g) || []).length };
  }, fs.readFileSync(f, "utf8"));
  check("page keeps its mailto: links: " + path.basename(f).slice(0, 50), n.kept >= n.src && n.src > 0, JSON.stringify(n));
}
// A thread link without its slug: Reddit's stub names the full URL; follow only the same post on reddit
const canon = await page.evaluate(() => {
  const R = globalThis.ORR_REBUILD;
  const stub = (v) => R.parseHtmlDoc(`<div id="canonical-url-updater" value="${v}"></div>`);
  const p = "/r/Salary/comments/1x5awcf/";
  return [
    R.canonicalThreadPath(stub("https://www.reddit.com/r/Salary/comments/1x5awcf/software_engineer_x/"), p),
    R.canonicalThreadPath(stub("https://www.reddit.com/r/Salary/comments/1x5awcf/software_engineer_x/"), "/comments/1x5awcf/"),
    R.canonicalThreadPath(stub("https://www.reddit.com/r/Salary/comments/zzzzzz/other/"), p),
    R.canonicalThreadPath(stub("https://evil.example/r/Salary/comments/1x5awcf/x/"), p),
    R.canonicalThreadPath(stub("javascript:alert(1)"), p),
    R.canonicalThreadPath(R.parseHtmlDoc('<div id="shreddit-redirect"><ac-call method="location.replace(&quot;/r/Salary/comments/1x5awcf/slug_y/&quot;)"></ac-call></div>'), p),
    R.canonicalThreadPath(R.parseHtmlDoc("<p>nothing</p>"), p),
  ];
});
check("short thread links follow Reddit's redirect (same post, reddit only)",
  JSON.stringify(canon) === JSON.stringify(["/r/Salary/comments/1x5awcf/software_engineer_x/", "/r/Salary/comments/1x5awcf/software_engineer_x/", null, null, null, "/r/Salary/comments/1x5awcf/slug_y/", null]), JSON.stringify(canon));
// Logged-out search results (*search* in the file name): new Reddit's search page or its
// /svc/shreddit/…/search/ partial → t3 data (no <shreddit-post> there), plus the next page
let searchThumbs = 0;
for (const f of files.filter(isSearch)) {
  const r = await page.evaluate((html) => {
    const R = globalThis.ORR_REBUILD;
    const { posts, next } = R.searchPostsFromHtml(R.parseHtmlDoc(html));
    return {
      n: posts.length, next: next && next.replace(/cursor=.*/, "cursor=…"),
      first: posts[0] && { name: posts[0].name, title: posts[0].title.slice(0, 50), sub: posts[0].subreddit, by: posts[0].author, score: posts[0].score, comments: posts[0].num_comments, thumb: (posts[0].thumbnail || "").slice(0, 40) },
      bad: posts.filter((p) => !/^t3_[a-z0-9]+$/.test(p.name) || !/^\/(r|user)\/[^/]+\/comments\/[a-z0-9]+\//.test(p.permalink) || !p.title || !p.subreddit || !p.author || !(p.created_utc > 1.1e9)).map((p) => p.name),
      counted: posts.filter((p) => p.score > 0 || p.num_comments > 0).length,
      thumbs: posts.filter((p) => p.thumbnail).length,
      items: (() => { try { return posts.map((p) => R.buildItem(p, { showSub: true, expandoButton: true })).join(""); } catch (e) { return "ERR " + e; } })(),
      page: R.buildSearchPage({ data: { children: posts.map((d) => ({ kind: "t3", data: d })), after: next } }, { params: { q: "x" } }).inner.length,
    };
  }, fs.readFileSync(f, "utf8"));
  console.log("\n== " + path.basename(f));
  console.log(JSON.stringify(Object.assign({}, r, { items: r.items.length })));
  check("search results parse", r.n >= 3 && !r.bad.length, JSON.stringify(r.bad));
  check("search results carry vote / comment counts", r.counted >= r.n / 2, r.counted + " of " + r.n);
  searchThumbs += r.thumbs;
  check("search results build (no empty domain, no /domain/ link)", /class="thing /.test(r.items) && !/<span class="domain">\((<[^>]*>)*\)/.test(r.items) && !/href="\/domain\//.test(r.items) && r.page > 0);
  check("search results continue on a partial", !!r.next && /^\/svc\/shreddit\/(r\/[^/]+\/)?search\/\?/.test(r.next), r.next);
}
if (files.some(isSearch)) check("search results carry thumbnails", searchThumbs > 0, searchThumbs + " thumbnails");
// Search-result hover peek: a thread page read only up to its post's end (how fetchPostOnly
// stops early) gives the same post; the peek shows its text / picture / link, escaped
for (const f of files.filter((x) => !isSearch(x) && /\/comments\/|_comments_/.test(path.basename(x)))) {
  const r = await page.evaluate((html) => {
    const R = globalThis.ORR_REBUILD;
    const end = html.indexOf("</shreddit-post>");
    if (end < 0) return null;
    const full = R.postFromShreddit(R.parseHtmlDoc(html).querySelector("shreddit-post"));
    const cut = R.postFromShreddit(R.parseHtmlDoc(html.slice(0, end + 16)).querySelector("shreddit-post"));
    const peek = R.postPeekHtml(R.postPeekParts(cut));
    return {
      same: JSON.stringify(full) === JSON.stringify(cut), kb: Math.round(end / 1024), of: Math.round(html.length / 1024),
      text: !!cut.selftext_html, peekText: /class="orr-peek-text"/.test(peek), img: /class="orr-peek-media"/.test(peek), peek: peek.slice(0, 100),
    };
  }, fs.readFileSync(f, "utf8"));
  if (!r) continue;
  console.log("\n== peek " + path.basename(f).slice(0, 60) + "  " + JSON.stringify(r));
  check("a thread page cut at its post's end parses to the same post", r.same, r.kb + " of " + r.of + " KB");
  check("the peek shows the post's text when it has one", r.peekText === r.text);
}
const peeks = await page.evaluate(() => {
  const R = globalThis.ORR_REBUILD;
  return [
    R.postPeekHtml(null),
    R.postPeekHtml(R.postPeekParts({ is_self: true, url: "https://www.reddit.com/r/a/comments/x/y/" })),
    R.postPeekHtml(R.postPeekParts({ is_self: false, url: "https://example.com/a?b=<i>", preview: { images: [{ source: { url: "https://external-preview.redd.it/p.jpg?a=1&b=2" } }] } })),
    R.postPeekHtml(R.postPeekParts({ is_self: false, url: "https://i.redd.it/x.png", preview: { images: [{ source: { url: "javascript:alert(1)" } }] } })),
    R.postPeekHtml(R.postPeekParts({ is_gallery: true, url: "https://www.reddit.com/gallery/x", gallery_data: { items: [{ media_id: "m0" }, { media_id: "m1" }] }, media_metadata: { m0: { s: { u: "https://i.redd.it/a.jpg" } } } })),
  ];
});
check("peek: nothing / link / escaping / no script URLs / gallery",
  /couldn't load/.test(peeks[0]) && /no description/.test(peeks[1]) &&
  /example\.com\/a\?b=&lt;i&gt;/.test(peeks[2]) && /src="https:\/\/external-preview\.redd\.it\/p\.jpg\?a=1&amp;b=2"/.test(peeks[2]) &&
  !/javascript:/.test(peeks[3]) && /no description/.test(peeks[3]) && /2 images/.test(peeks[4]) && /i\.redd\.it\/a\.jpg/.test(peeks[4]), JSON.stringify(peeks));
// Combined r/a+b listings, logged out: old reddit's HTML → t3 data (issue #31)
let oldThumbs = 0;
for (const f of files.filter(isOldListing)) {
  const r = await page.evaluate((html) => {
    const R = globalThis.ORR_REBUILD;
    const doc = R.parseHtmlDoc(html);
    const els = Array.from(doc.querySelectorAll("#siteTable .thing.link[data-fullname]"));
    const posts = els.map(R.postFromOldThing).filter(Boolean);
    const kinds = {};
    posts.forEach((p) => { const k = p.orr_lazy_expando ? "lazy " + p.orr_lazy_expando : p.post_hint === "image" ? "image" : p.is_self ? "self" : "link"; kinds[k] = (kinds[k] || 0) + 1; });
    const items = posts.map((p) => R.buildItem(p, { showSub: true, expandoButton: true })).join("");
    // a self post's expando button: only if old reddit had one (it has text)
    const selfBtns = els.filter((el) => / self /.test(" " + el.className + " ")).map((el) => !!el.querySelector(".expando-button"));
    const selfLazy = els.map((el) => [el, R.postFromOldThing(el)]).filter(([el, p]) => p && p.is_self).map(([el, p]) => !!p.orr_lazy_expando);
    return {
      els: els.length, posts: posts.length, promoted: els.filter((el) => el.getAttribute("data-promoted") === "true").length, kinds,
      bad: posts.filter((p) => !p.title || !p.subreddit || !p.author || !(p.created_utc > 1.1e9) || !/^https:\/\//.test(p.url) || !p.domain).map((p) => p.name),
      thumbs: posts.filter((p) => /^https:\/\//.test(p.thumbnail || "")).length,
      counted: posts.filter((p) => p.score > 0 || p.num_comments > 0).length,
      selfMatch: JSON.stringify(selfBtns) === JSON.stringify(selfLazy),
      lazyAttr: (items.match(/data-orr-lazyexp="1"/g) || []).length === posts.filter((p) => p.orr_lazy_expando).length,
      lazyBtn: (items.match(/class="expando-button collapsed/g) || []).length >= posts.filter((p) => p.orr_lazy_expando).length,
      unsafe: /<script|onerror=|onclick=/i.test(items) || /javascript:(?!void\(0\))/i.test(items), // (old reddit's onclick="click_thing(this)" must not come along)
      next: (/[?&]after=(t3_[a-z0-9]+)/i.exec((doc.querySelector(".nav-buttons .next-button a[href]") || { getAttribute: () => "" }).getAttribute("href")) || [])[1] || null,
      paths: [R.oldListingPath({ basePath: "/r/a+b", sort: "hot" }, {}), R.oldListingPath({ basePath: "/r/a+b/top", sort: "top" }, { t: "week", after: "t3_x", count: 25 }), R.oldListingPath({ basePath: "/r/a+b/new", sort: "new" }, { t: "week", after: "t3_y", count: 50 })],
    };
  }, fs.readFileSync(f, "utf8"));
  console.log("\n== old listing " + path.basename(f).slice(0, 60) + "  " + JSON.stringify(r));
  check("old-reddit listing parses (every post but ads)", r.posts >= 10 && r.posts === r.els - r.promoted && !r.bad.length, JSON.stringify(r.bad));
  check("old-reddit listing: vote / comment counts", r.counted >= r.posts / 2, r.counted + " counted");
  oldThumbs += r.thumbs;
  check("old-reddit listing: text / gallery / video previews fill in when opened", r.selfMatch && r.lazyAttr && r.lazyBtn && !r.unsafe, JSON.stringify(r.kinds));
  check("old-reddit listing: next page", /^t3_/.test(r.next || ""), r.next);
  check("old-reddit listing paths", JSON.stringify(r.paths) === JSON.stringify(["/r/a+b/", "/r/a+b/top/?t=week&count=25&after=t3_x", "/r/a+b/new/?count=50&after=t3_y"]), JSON.stringify(r.paths));
}
if (files.some(isOldListing)) check("old-reddit listings carry thumbnails", oldThumbs > 0, oldThumbs + " thumbnails");
// Logged-out search URL: posts only, old reddit's sort / time / restrict_sr mapped onto new Reddit's
const spath = await page.evaluate(() => {
  const R = globalThis.ORR_REBUILD;
  return [
    R.htmlSearchPath({ sub: null }, { q: "Gemma 5 LLM capabilities", sort: "relevance", t: "all" }),
    R.htmlSearchPath({ sub: "LocalLLaMA" }, { q: "gemma", sort: "top", t: "week", restrict_sr: true }),
    R.htmlSearchPath({ sub: "LocalLLaMA" }, { q: "gemma", sort: "new", t: "all", restrict_sr: false }),
    R.htmlSearchPath({ sub: "../x" }, { q: "a&b", restrict_sr: true }),
  ];
});
check("logged-out search paths", JSON.stringify(spath) === JSON.stringify([
  "/svc/shreddit/search/?q=Gemma+5+LLM+capabilities&type=posts",
  "/svc/shreddit/r/LocalLLaMA/search/?q=gemma&type=posts&sort=top&t=week",
  "/svc/shreddit/search/?q=gemma&type=posts&sort=new",
  "/svc/shreddit/search/?q=a%26b&type=posts",
]), JSON.stringify(spath));
// Exact time on hover (issue #32): in the reader's own time zone, old reddit's format
{
  const tzCtx = await browser.newContext({ timezoneId: "America/New_York", locale: "en-US" });
  const tp = await tzCtx.newPage();
  await tp.route("https://www.reddit.com/orr-offline", (r) => r.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><html><head></head><body></body></html>" }));
  await tp.goto("https://www.reddit.com/orr-offline");
  await tp.addScriptTag({ content: "globalThis.chrome = { runtime: { getURL: (p) => p, sendMessage: () => Promise.resolve() }, storage: { local: { get: (k, cb) => cb && cb({}), set: () => {} }, sync: { get: (k, cb) => cb && cb({}), set: () => {} }, onChanged: { addListener: () => {} } } };" });
  for (const f of ["common.js", "rebuild.js"]) await tp.addScriptTag({ content: fs.readFileSync(path.join(repo, f), "utf8") });
  const tt = await tp.evaluate(() => {
    const R = globalThis.ORR_REBUILD;
    const d = { name: "t3_x", id: "x", title: "t", author: "a", subreddit: "s", created_utc: 1792523779, permalink: "/r/s/comments/x/t/" };
    const c = { name: "t1_y", id: "y", author: "a", body_html: "<p>c</p>", created_utc: 1796227200, score: 1, replies: "" };
    return {
      summer: R.exactTime(1792523779), winter: R.exactTime(1796227200), none: R.exactTime(0),
      post: (R.buildItem(d, {}).match(/<time [^>]*>/) || [""])[0],
      comment: (R.buildComment(c, { linkId: "t3_x" }).match(/<time [^>]*>/) || [""])[0],
    };
  });
  check("exact time on hover, in the reader's time zone", tt.summer === "Tue Oct 20 15:16:19 2026 EDT" && tt.winter === "Wed Dec 2 11:00:00 2026 EST" && tt.none === "", JSON.stringify(tt));
  check("posts and comments carry it as their <time>'s tooltip", /title="Tue Oct 20 15:16:19 2026 EDT"/.test(tt.post) && /title="Wed Dec 2 11:00:00 2026 EST"/.test(tt.comment), JSON.stringify([tt.post, tt.comment]));
  await tzCtx.close();
}
// Looks like old reddit (the 2026-11-12 store review): scores, thumbnail sizes, the expand
// button's place, the header line, the top bar, and a subreddit's own look from /r/x+x/.
const look = await page.evaluate(() => {
  const R = globalThis.ORR_REBUILD;
  const base = { name: "t3_x", id: "x", title: "t", author: "a", subreddit: "s", created_utc: 1792523779, permalink: "/r/s/comments/x/t/", score: 1 };
  const th = (extra) => (R.buildItem(Object.assign({}, base, { is_self: false, url: "https://e.com/a", domain: "e.com" }, extra), {}).match(/<a class="thumbnail[^>]*><img [^>]*>/) || [""])[0];
  const self = R.buildItem(Object.assign({}, base, { is_self: true, selftext_html: '<div class="md"><p>hi</p></div>' }), { expandoButton: true });
  const hdr = (n) => R.buildHeader({ pageName: n, pageHref: "/", route: { scope: "sub", sub: "technology" } });
  const oldPage = '<html><head><link rel="stylesheet" href="//a.thumbs.redditmedia.com/AbC-1.css" title="applied_subreddit_stylesheet" type="text/css"></head><body>' +
    '<div id="header"><div id="header-bottom-left"><a href="/r/technology/" id="header-img-a"><img id="header-img" src="//a.thumbs.redditmedia.com/Hd-2.png" alt="technology" title="tech"></a>&nbsp;<span class="hover pagename redditname"><a href="/r/technology/">technology</a></span></div></div>' +
    '<div class="side"><div class="spacer"><div class="sidebox submit submit-link"><div class="morelink"><a href="https://www.reddit.com/r/technology/submit" class="login-required">Submit a new link</a></div></div></div>' +
    '<div class="spacer"><div class="sidebox submit submit-text"><div class="morelink"><a href="javascript:alert(1)">Evil</a></div></div></div>' +
    '<div class="spacer"><div class="titlebox"><h1 class="hover redditname"><a href="/r/technology/" class="hover">technology</a></h1>' +
    '<span class="fancy-toggle-button subscribe-button toggle" data-sr_name="technology"><a class="option active add login-required" href="#">join</a></span>' +
    '<form action="#" class="usertext"><input type="hidden" name="thing_id" value="t5_2qh16"><div class="usertext-body"><div class="md"><p onclick="x()">Hi <a href="javascript:alert(1)">bad</a> <a href="/r/x">ok</a></p><script>bad()</script><h3>Rules</h3></div></div></form>' +
    '<div class="bottom">a community for 18 years</div></div></div></div><a name="content"></a><div class="content"><div id="siteTable" class="sitetable linklisting">' +
    '<div class=" thing id-t3_a odd link linkflair linkflair-business"><span class="rank">1</span><div class="midcol"></div><a class="thumbnail" href="/x"><img src="https://b.thumbs.redditmedia.com/t.jpg" width="70" height="46"></a><div class="entry"><div class="top-matter"><p class="title"><span class="linkflairlabel">Business</span><a class="title" href="/x">A</a></p></div></div></div>' +
    '</div><div class="nav-buttons"></div></div></body></html>';
  const old = R.oldSubFromHtml(oldPage);
  const evil = R.oldSubFromHtml(oldPage.replace("//a.thumbs.redditmedia.com/AbC-1.css", "https://evil.example/x.css").replace("//a.thumbs.redditmedia.com/Hd-2.png", "https://evil.example/h.png"));
  const side = old ? R.buildOldSidebar(old, null) : "";
  return {
    scores: [9999, 10000, 23859, 99949, 100000, 439512, -5].map(R.scoreText),
    thJson: th({ thumbnail: "https://b.thumbs.redditmedia.com/t.jpg", thumbnail_width: 140, thumbnail_height: 93 }),
    thUrl: th({ thumbnail: "https://preview.redd.it/x.jpeg?width=140&height=140&crop=1:1" }),
    thNone: th({ thumbnail: "https://external-preview.redd.it/x.jpeg?width=140&crop=smart" }),
    thTall: th({ thumbnail: "https://preview.redd.it/x.jpeg?width=108&height=216", preview: { images: [{ source: { url: "https://preview.redd.it/big.jpeg?a=1&amp;b=2", width: 1080, height: 2160 }, resolutions: [{ url: "https://preview.redd.it/s.jpeg?w=320", width: 320 }, { url: "https://preview.redd.it/m.jpeg?w=640&amp;s=x", width: 640 }, { url: "https://preview.redd.it/l.jpeg?w=960", width: 960 }] }] } }),
    zooms: [R.thumbZoomSrc({ orr_zoom: "https://a.b/c.jpg" }), R.thumbZoomSrc({ preview: { images: [{ source: { url: "https://p/s.jpg" }, resolutions: [{ url: "https://p/r1.jpg", width: 108 }] }] } }), R.thumbZoomSrc({ preview: { images: [{ source: { url: "javascript:x" } }] } }), R.thumbZoomSrc({})],
    btnAfterTitle: /<div class="top-matter"><p class="title">[\s\S]*?<\/p><div class="expando-button collapsed selftext"/.test(self),
    hSub: hdr("r/technology"), hMulti: hdr("r/pics+technology"), hFront: hdr("reddit.com"),
    old: old && Object.assign({}, old, { md: old.md }), evilCss: evil && evil.css, evilHeader: evil && evil.header,
    notOld: R.oldSubFromHtml("<html><body><shreddit-app></shreddit-app></body></html>"),
    side,
  };
});
check("scores read like old reddit's (23.9k, 439k)", JSON.stringify(look.scores) === JSON.stringify(["9999", "10.0k", "23.9k", "99.9k", "100k", "439k", "-5"]), JSON.stringify(look.scores));
check("thumbnails 70px wide, height in proportion (never 70×70 for a wide image)", /width="70" height="46"/.test(look.thJson) && /width="70" height="70"/.test(look.thUrl) && /width="70"(?! height)/.test(look.thNone) && !/height=/.test(look.thNone), JSON.stringify([look.thJson, look.thUrl, look.thNone]));
check("a tall thumbnail is at most 70 tall, and carries a ~640px picture to zoom to", /width="70" height="70"/.test(look.thTall) && /data-orr-zoom="https:\/\/preview\.redd\.it\/m\.jpeg\?w=640&amp;s=x"/.test(look.thTall), look.thTall);
check("zoom picture: its own, else the preview nearest 640px, https only", JSON.stringify(look.zooms) === JSON.stringify(["https://a.b/c.jpg", "https://p/r1.jpg", "", ""]), JSON.stringify(look.zooms));
check("expand button under the title, beside the tagline", look.btnAfterTitle);
check("header: logo + page name + tabs in one line, old reddit's names", /<div id="header-bottom-left"><a href="\/" id="header-img"/.test(look.hSub) && />technology<\/a><\/span>/.test(look.hSub) && !/>r\/technology</.test(look.hSub) && />multi<\/a>/.test(look.hMulti) && !/pagename/.test(look.hFront), look.hSub.slice(0, 400));
check("top bar: \"-\" between items, \"|\" between the lists", /popular<\/a><\/li><li><span class="separator">-<\/span><a href="\/r\/all\/"/.test(look.hSub) && /&nbsp;\|&nbsp;/.test(look.hSub), "");
const o = look.old || {};
check("a subreddit's old page: stylesheet, header image, name, id", o.css === "https://a.thumbs.redditmedia.com/AbC-1.css" && o.header && o.header.src === "https://a.thumbs.redditmedia.com/Hd-2.png" && o.header.title === "tech" && o.name === "technology" && o.sr === "t5_2qh16", JSON.stringify(Object.assign({}, o, { md: undefined })));
check("…its settings: thumbnails on, flair before the title, flair classes", o.thumbs === true && o.flairLeft === true && o.flairClasses && o.flairClasses.business === "business", JSON.stringify([o.thumbs, o.flairLeft, o.flairClasses]));
check("…its sidebar text cleaned (no script, no handlers, no javascript: links)", /Hi/.test(o.md || "") && /<h3>Rules<\/h3>/.test(o.md || "") && /href="\/r\/x"/.test(o.md || "") && !/script|onclick|javascript:/i.test(o.md || ""), o.md);
check("…only reddit's own submit links, only reddit-hosted stylesheet / image", (o.submits || []).length === 1 && o.submits[0].href === "/r/technology/submit" && look.evilCss === "" && look.evilHeader === null, JSON.stringify([o.submits, look.evilCss, look.evilHeader]));
check("…new Reddit's page instead → no old look", look.notOld === null);
check("old sidebar: submit, title box with join + text + age, moderators", /sidebox submit submit-link/.test(look.side) && /class="titlebox"/.test(look.side) && /data-sr="t5_2qh16"/.test(look.side) && /a community for 18 years/.test(look.side) && /message the mods/.test(look.side) && !/<script|onclick|javascript:alert/i.test(look.side), look.side.slice(0, 300));
const dates = await page.evaluate(() => [globalThis.ORR_REBUILD.isoToUtc("2026-10-14T19:20:16.991000+0000"), globalThis.ORR_REBUILD.isoToUtc("2026-10-14T10:28:29.199Z")]);
check("isoToUtc", dates[0] === Date.UTC(2026, 9, 14, 19, 20, 16, 991) / 1000 && dates[1] === Date.UTC(2026, 9, 14, 10, 28, 29, 199) / 1000, JSON.stringify(dates));
// An interactive app post (Devvit): the thread page's own app element is kept for the
// runtime to put back (mountApps) — its init, its height variable, the loader for its code —
// and a post without it gets the "open it on Reddit" note
const app = await page.evaluate(() => {
  const R = globalThis.ORR_REBUILD;
  const html = `<shreddit-post id="t3_app1" post-type="customPost" permalink="/r/maps/comments/app1/a_map/" post-title="A map" author="u1" subreddit-name="maps" score="5" comment-count="2" created-timestamp="2026-11-17T22:50:37.664000+0000">
    <div slot="post-media-container"><faceplate-loader name="Devvit2CustomPostFeature_X1" src="concat:A1,B2" loading="eager" data-prefix="en-US/"><script>SML.load(["A1"])</script></faceplate-loader>
    <devvit2-custom-post><devvit2-surface data-post-click-location="devvit-surface" style="--devvit2-surface-height-post-style: 512px; color: red; --devvit2-surface-background-color-post-style: #00000000;" init="{&quot;entrypointUrl&quot;:&quot;https://maps-1-webview.devvit.net/a.html&quot;,&quot;postId&quot;:&quot;t3_app1&quot;,&quot;note&quot;:&quot;a &lt;b&gt; &amp; c&quot;}" slot="surface"></devvit2-surface></devvit2-custom-post></div>
  </shreddit-post>`;
  const d = R.postFromShreddit(R.parseHtmlDoc(html).querySelector("shreddit-post"));
  const item = R.buildItem(d, { rank: "", expandText: true });
  const box = new DOMParser().parseFromString(item, "text/html").querySelector(".orr-app");
  const bare = R.buildItem(R.postFromShreddit(R.parseHtmlDoc(html.replace(/<devvit2-custom-post>[\s\S]*<\/devvit2-custom-post>/, "")).querySelector("shreddit-post")), { rank: "", expandText: true });
  return {
    app: d.orr_app, surface: d.orr_app_surface,
    init: box && box.getAttribute("data-orr-app-init"), style: box && box.getAttribute("data-orr-app-style"), loader: box && box.getAttribute("data-orr-app-loader"),
    hiddenNote: /class="expando-container orr-app-note" hidden/.test(item), noScript: !/SML\.load|<script/.test(item),
    bareNote: /orr-app-note/.test(bare) && !/orr-app"/.test(bare) && /This post is an interactive Reddit app\./.test(bare),
  };
});
check("app post: the app's element kept (init, height variable only, its code's loader)",
  app.app === true && app.surface && JSON.parse(app.init).entrypointUrl === "https://maps-1-webview.devvit.net/a.html" && JSON.parse(app.init).note === "a <b> & c" &&
  app.style === "--devvit2-surface-height-post-style: 512px; --devvit2-surface-background-color-post-style: #00000000" && app.loader === "Devvit2CustomPostFeature_X1",
  JSON.stringify({ style: app.style, loader: app.loader, init: (app.init || "").slice(0, 80) }));
check("…the note there but hidden, no script of Reddit's carried over; without the element: the note", app.hiddenNote && app.noScript && app.bareNote, JSON.stringify([app.hiddenNote, app.noScript, app.bareNote]));
// /media?url=…: the picture the add-on shows there — only an https one on Reddit's picture hosts
const media = await page.evaluate(() => {
  const m = (u) => globalThis.ORR.mediaImageUrl(new URL(u));
  const q = (u) => "https://www.reddit.com/media?url=" + encodeURIComponent(u);
  return [
    m(q("https://i.redd.it/i6uvpzmjvk2i1.jpeg")),
    m(q("https://preview.redd.it/a.jpeg?width=640&crop=smart&auto=webp&s=3ed0")),
    m("https://www.reddit.com/media?solution=1&js_challenge=1&jsc_token=2&jsc_orig_r=&url=" + encodeURIComponent("https://external-preview.redd.it/b.png")),
    m(q("http://i.redd.it/a.jpeg")), m(q("javascript:alert(1)")), m(q("https://example.com/a.jpeg")), m(q("https://i.redd.it.example.com/a.jpeg")),
    m(q("https://user:pw@i.redd.it/a.jpeg")), m("https://www.reddit.com/media"), m(q("https://i.redd.it/a.jpeg").replace("/media", "/r/pics/media")), m("https://www.reddit.com/media?url=not a url"),
  ];
});
check("/media?url=: Reddit's picture hosts (https) only", media[0] === "https://i.redd.it/i6uvpzmjvk2i1.jpeg" &&
  media[1] === "https://preview.redd.it/a.jpeg?width=640&crop=smart&auto=webp&s=3ed0" && media[2] === "https://external-preview.redd.it/b.png" &&
  media.slice(3).every((x) => x === null), JSON.stringify(media));
// www.reddit.com/video/<id> (where v.redd.it/<id> sends a page load now): the video's id; and a
// video post's title leads to the post itself, not to v.redd.it (2026-12-15, an r/mexico video)
const vid = await page.evaluate(() => {
  const v = (u) => globalThis.ORR.videoPageId(new URL(u));
  const R = globalThis.ORR_REBUILD;
  const base = { name: "t3_1yl2zaj", id: "1yl2zaj", permalink: "/r/mexico/comments/1yl2zaj/la_ciudad/", title: "t", author: "a", subreddit: "mexico", domain: "v.redd.it", score: 1, num_comments: 1, created_utc: 1 };
  const href = (url) => { const m = /<a class="title may-blank" href="([^"]*)"/.exec(R.buildItem(Object.assign({}, base, { url }), { expandoButton: true })); return m && m[1]; };
  return {
    ids: [v("https://www.reddit.com/video/t67eeia6dm7i1"), v("https://www.reddit.com/video/t67eeia6dm7i1/?solution=1&js_challenge=1&jsc_token=2"),
      v("https://www.reddit.com/video/"), v("https://www.reddit.com/video/a.b"), v("https://www.reddit.com/video/t67eeia6dm7i1/x"), v("https://www.reddit.com/r/x/video/t67eeia6dm7i1")],
    hrefs: [href("https://v.redd.it/t67eeia6dm7i1"), href("https://v.redd.it/t67eeia6dm7i1/"), href("https://v.redd.it/t67eeia6dm7i1/CMAF_720.mp4"), href("https://example.com/a")],
  };
});
check("/video/<id>: the video's id, nothing else", vid.ids[0] === "t67eeia6dm7i1" && vid.ids[1] === "t67eeia6dm7i1" && vid.ids.slice(2).every((x) => x === null), JSON.stringify(vid.ids));
check("a video post's title leads to its post (a video's file or another site's link stays)", vid.hrefs[0] === "/r/mexico/comments/1yl2zaj/la_ciudad/" &&
  vid.hrefs[1] === vid.hrefs[0] && vid.hrefs[2] === "https://v.redd.it/t67eeia6dm7i1/CMAF_720.mp4" && vid.hrefs[3] === "https://example.com/a", JSON.stringify(vid.hrefs));
// A video post Reddit sends without its MP4 list (packaged-media-json), or without its player at all
// (just the poster picture): it still plays, from v.redd.it's manifest, with its poster
// (2026-12-15, r/mexico: the post showed no video). A link post with a picture stays a link.
const nomp4 = await page.evaluate(() => {
  const R = globalThis.ORR_REBUILD;
  const P = "https://external-preview.redd.it/p.jpeg?width=640&amp;crop=smart&amp;s=1";
  const post = (href, type, media) => '<shreddit-post id="t3_1yl2zaj" post-type="' + type + '" permalink="/r/mexico/comments/1yl2zaj/la_ciudad/" content-href="' + href +
    '" domain="' + (/v\.redd\.it/.test(href) ? "v.redd.it" : "example.com") + '" subreddit-name="mexico" author="a" post-title="t" created-timestamp="2026-12-15T00:38:51.497000+0000" score="1" comment-count="1">' +
    '<div slot="post-media-container">' + media + "</div></shreddit-post>";
  const player = '<shreddit-async-loader bundlename="shreddit_player_loader"><shreddit-player src="https://v.redd.it/t67eeia6dm7i1/HLSPlaylist.m3u8?f=sd&amp;v=1" poster="' + P + '">' +
    '<source src="https://v.redd.it/t67eeia6dm7i1/HLSPlaylist.m3u8?f=sd&amp;v=1" type="application/vnd.apple.mpegURL"><img alt="media poster" src="' + P + '" slot="poster"></shreddit-player></shreddit-async-loader>';
  const picture = '<img data-post-media-primary src="' + P + '" srcset="https://external-preview.redd.it/p.jpeg?width=108&amp;s=1 108w, ' + P + ' 640w">';
  const one = (html) => {
    const p = R.postFromShreddit(R.parseHtmlDoc("<html><body>" + html + "</body></html>").querySelector("shreddit-post"));
    const ex = R.postExpando(p);
    return { video: !!p.is_video, url: p.media && p.media.reddit_video && p.media.reddit_video.fallback_url, type: ex && ex.type,
      dash: ex && (/data-dash-url="([^"]*)"/.exec(ex.html) || [])[1], poster: ex && /poster="https:\/\/external-preview\.redd\.it\/p\.jpeg\?width=640/.test(ex.html), thumb: p.thumbnail };
  };
  return { player: one(post("https://v.redd.it/t67eeia6dm7i1", "video", player)), picture: one(post("https://v.redd.it/t67eeia6dm7i1", "video", picture)),
    link: one(post("https://example.com/a", "link", picture)),
    itself: one(post("https://www.reddit.com/r/mexico/comments/1yl2zaj/la_ciudad/", "video", player).replace('domain="example.com"', 'domain="v.redd.it"')) };
});
const fromManifest = (x) => x.video && x.url === "https://v.redd.it/t67eeia6dm7i1/CMAF_480.mp4?source=fallback" && x.type === "video" &&
  x.dash === "https://v.redd.it/t67eeia6dm7i1/DASHPlaylist.mpd" && x.poster;
check("a video post without its MP4 list plays from v.redd.it's manifest, with its poster", fromManifest(nomp4.player), JSON.stringify(nomp4.player));
check("a video post without its player (just its picture) plays from v.redd.it's manifest, with its poster and thumbnail",
  fromManifest(nomp4.picture) && /width=108/.test(nomp4.picture.thumb || ""), JSON.stringify(nomp4.picture));
check("a link post with a picture stays a link (no video)", !nomp4.link.video && !nomp4.link.url && /width=108/.test(nomp4.link.thumb || ""), JSON.stringify(nomp4.link));
check("a video post whose link is its own page still shows its video (not just its text)", fromManifest(nomp4.itself), JSON.stringify(nomp4.itself));
// Reddit's browser-check answer out of the address — the page's own query and hash stay
const jsc = await page.evaluate(() => {
  const w = (u) => globalThis.ORR.withoutChallenge(new URL(u));
  const ch = "solution=038c4a3f&js_challenge=1&jsc_token=2824be10&jsc_orig_r=";
  return [
    w("https://www.reddit.com/r/GTA/comments/1y0ag5r/gta_6_map/?" + ch),
    w("https://www.reddit.com/search/?q=gta+map&" + ch + "&type=link"),
    w("https://www.reddit.com/r/GTA/top/?t=week&" + ch + "#siteTable"),
    w("https://www.reddit.com/r/GTA/"), w("https://www.reddit.com/search/?q=solution&solution=x"),
  ];
});
check("browser-check answer out of the address; the page's own query and hash kept", jsc[0] === "/r/GTA/comments/1y0ag5r/gta_6_map/" &&
  jsc[1] === "/search/?q=gta+map&type=link" && jsc[2] === "/r/GTA/top/?t=week#siteTable" && jsc[3] === null && jsc[4] === null, JSON.stringify(jsc));
// Inline event handlers out of fetched HTML before parsing (Chrome logs a CSP error for each),
// tags only: quoted values kept whole, page text and other attributes untouched
const inl = await page.evaluate(() => {
  const d = globalThis.ORR_REBUILD.dropInlineHandlers;
  const cases = [
    [`<a href="#" onclick="return change_state(this, 'hide', hide_thing);">hide</a>`, `<a href="#">hide</a>`],
    [`<a title="a > b" onclick="return x>1" class="c">t</a>`, `<a title="a > b" class="c">t</a>`],
    [`<p>set online="yes" and onclick=1 &lt;a onclick="x"&gt;</p>`, null],
    [`<a title="see onclick=x" data-y='z onload="q"'>t</a>`, null],
    [`<img src=a.png onerror='x()' ONLOAD=y alt=z>`, `<img src=a.png alt=z>`],
    [`<shreddit-post on-air="1" permalink="/r/a/">`, null],
    [`<div\n  class="thing"\n  onclick="click_thing(this)"\n  data-fullname="t3_x">`, `<div\n  class="thing"\n  data-fullname="t3_x">`],
  ];
  return cases.map(([inp, want]) => { const got = d(inp); return { ok: got === (want === null ? inp : want), got }; });
});
check("inline event handlers dropped from fetched HTML (tags only; text, quoted values, other attributes kept)", inl.every((x) => x.ok), JSON.stringify(inl.filter((x) => !x.ok)));
// A comment that is one picture shows ONE picture (2026-11-20, r/AlignmentChartFills 1y0tlcm's
// top comment): Reddit's markup for an uploaded GIF (a link to i.redd.it around a player of its
// MP4) and for a picture under text (a figure: link around an <img>), as the thread page sends them.
const pics = await page.evaluate(() => {
  const R = globalThis.ORR_REBUILD;
  const html = `<shreddit-comment thingid="t1_gif" author="a" score="3938" content-type="image"><div class="md" id="t1_gif-comment-rtjson-content" slot="comment">
    <shreddit-async-loader bundlename="shreddit_player_loader"><div id="t1_gif-post-rtjson-content" class="py-0" dir="auto"><figure class="rte-media"><div>
    <a href="https://i.redd.it/rwadvr7dzo2i1.gif" rel="noopener ugc" target="_blank" class="w-fit max-w-full"><div class="isolate overflow-hidden" style="width: 194px; aspect-ratio: 194/240;">
    <shreddit-async-loader bundlename="shreddit_player_loader"><shreddit-player src="https://preview.redd.it/rwadvr7dzo2i1.gif?width=403&amp;format=mp4&amp;s=5fd6" gif="" autoplay="" media-placement="comment">
    <source src="https://preview.redd.it/rwadvr7dzo2i1.gif?width=403&amp;format=mp4&amp;s=5fd6"></shreddit-player></shreddit-async-loader></div></a></div></figure></div></shreddit-async-loader></div></shreddit-comment>
    <shreddit-comment thingid="t1_img" author="b" score="1151" content-type="image"><div class="md" id="t1_img-comment-rtjson-content" slot="comment"><div id="t1_img-post-rtjson-content" dir="auto">
    <p>Michael Carrol, UK.</p> <figure class="rte-media"><a href="https://preview.redd.it/x-v0-5mx1zgcurp2i1.jpeg?width=310&amp;format=pjpg&amp;s=d79a" rel="noopener ugc" target="_blank" class="w-fit">
    <img src="https://preview.redd.it/x-v0-5mx1zgcurp2i1.jpeg?width=310&amp;format=pjpg&amp;s=d79a" alt="Comment Image" class="mb-0 max-w-[240px]" width="160" height="auto" loading="lazy"></a></figure></div></div></shreddit-comment>`;
  // (the same GIF as Chromium was sent it: its MP4 through cf.preview.redd.it)
  const cf = html.split("</shreddit-comment>")[0].replace(/t1_gif/g, "t1_gifcf").replace(/https:\/\/preview\.redd\.it\//g, "https://cf.preview.redd.it/") + "</shreddit-comment>";
  const tree = R.commentsFromHtml(R.parseHtmlDoc(html + cf), "t3_x");
  return tree.map((c) => { const d = document.createElement("div"); d.innerHTML = c.data.body_html; return { media: [...d.querySelectorAll("img, video, iframe")].map((m) => m.tagName + " " + m.getAttribute("src")), links: d.querySelectorAll("a[href]").length, text: d.textContent.replace(/\s+/g, " ").trim() }; });
});
check("a comment that is one GIF shows one picture (its MP4, linked to the GIF)", pics[0] && pics[0].media.length === 1 && /^VIDEO https:\/\/preview\.redd\.it\/rwadvr7dzo2i1\.gif\?width=403&format=mp4/.test(pics[0].media[0]) && pics[0].links === 1 && pics[0].text === "", JSON.stringify(pics[0]));
check("…also when its MP4 comes from cf.preview.redd.it (not an empty link)", pics[2] && pics[2].media.length === 1 && /^VIDEO https:\/\/cf\.preview\.redd\.it\/rwadvr7dzo2i1\.gif\?width=403&format=mp4/.test(pics[2].media[0]) && pics[2].links === 1, JSON.stringify(pics[2]));
check("a comment with text and a picture shows the text and one picture", pics[1] && pics[1].media.length === 1 && /^IMG /.test(pics[1].media[0]) && pics[1].text === "Michael Carrol, UK.", JSON.stringify(pics[1]));
// A mod's announcement (AutoModerator's sticky) is just its text: not new Reddit's
// "Moderator Announcement  Read More »" bar over it (with or without the text's own element)
const modc = await page.evaluate(() => {
  const R = globalThis.ORR_REBUILD;
  const bar = `<faceplate-tracker source="shreddit_read_mod_comment" action="click" noun="button"><div class="py-0 xs:mx-xs">
    Moderator Announcement <a rpl="" class="m-0 a no-underline" href="#">Read More »</a></div></faceplate-tracker>`;
  const html = `<shreddit-comment thingid="t1_mod" author="AutoModerator" score="1" is-mod-distinguished=""><div class="md" id="t1_mod-comment-rtjson-content" slot="comment">
    <shreddit-mod-comment>${bar}<span class="hidden"><div id="t1_mod-post-rtjson-content" class="py-0" dir="auto">
    <p>Hello, Thank you for contributing.</p><ul><li><p>Please ensure that your chart is not <a href="https://www.reddit.com/r/x/comments/1n3ka17/">banned</a>.</p></li></ul>
    <p><em>I am a bot.</em></p></div></span></shreddit-mod-comment></div></shreddit-comment>
    <shreddit-comment thingid="t1_mod2" author="AutoModerator" score="1"><div class="md" id="t1_mod2-comment-rtjson-content" slot="comment">
    <shreddit-mod-comment>${bar}<span class="hidden"><p>Plain note.</p></span></shreddit-mod-comment></div></shreddit-comment>`;
  return R.commentsFromHtml(R.parseHtmlDoc(html), "t3_x").map((c) => c.data.body_html.replace(/\s+/g, " "));
});
check("a mod's announcement is just its text (no \"Moderator Announcement  Read More »\" bar)",
  modc.length === 2 && modc.every((h) => !/Moderator Announcement|Read More|href="#"/.test(h)) &&
  /^<div class="md"> ?<p>Hello, Thank you for contributing\.<\/p><ul><li><p>Please ensure that your chart is not <a href="https:\/\/www\.reddit\.com\/r\/x\/comments\/1n3ka17\/">banned<\/a>\.<\/p><\/li><\/ul> ?<p><em>I am a bot\.<\/em><\/p> ?<\/div>$/.test(modc[0]) &&
  /<p>Plain note\.<\/p>/.test(modc[1]), JSON.stringify(modc));
// A stickied (pinned) comment shows old reddit's green "stickied comment" after its time; a
// moderator's (or admin's) comment, the green name and [M] (red, [A]). Logged out, Reddit marks the
// first with <shreddit-comment-badges stickied> (r/aviation 1yll70e, 2026-12-16: pinned, but not
// marked as a moderator's) and the second with is-mod-distinguished; logged in, the JSON says so.
const sticky = await page.evaluate(() => {
  const R = globalThis.ORR_REBUILD;
  const html = `<shreddit-comment thingid="t1_pin" author="gavriellloken" score="1" created="2026-12-15T17:24:53.773000+0000" permalink="/r/aviation/comments/1yll70e/comment/pin/" depth="0">
    <shreddit-comment-badges thing-id="t1_pin" stickied=""></shreddit-comment-badges><div class="md" slot="comment"><p>The seatbelts fastened flair has been turned on.</p></div>
    <shreddit-comment thingid="t1_kid" author="someone" score="3" permalink="/r/aviation/comments/1yll70e/comment/kid/" depth="1" parentid="t1_pin">
    <shreddit-comment-badges thing-id="t1_kid"></shreddit-comment-badges><div class="md" slot="comment"><p>ok</p></div></shreddit-comment></shreddit-comment>
    <shreddit-comment thingid="t1_mod" author="aviation_mod" score="5" permalink="/r/aviation/comments/1yll70e/comment/mod/" depth="0" is-mod-distinguished="">
    <shreddit-comment-badges thing-id="t1_mod" stickied=""></shreddit-comment-badges><div class="md" slot="comment"><p>Read the rules.</p></div></shreddit-comment>`;
  const tree = R.commentsFromHtml(R.parseHtmlDoc(html), "t3_1yll70e");
  const out = (d) => { const w = document.createElement("div"); w.innerHTML = R.buildComment(d, { linkId: "t3_x" }); const t = w.firstElementChild;
    const tl = t.querySelector(":scope > .entry > .tagline");
    return { stickied: t.classList.contains("stickied"), label: (tl.querySelector(".stickied-tagline") || {}).textContent || "", labelAfterTime: !!tl.querySelector("time + .stickied-tagline"),
      author: tl.querySelector("a.author").className, mark: (tl.querySelector(".userattrs") || {}).textContent || "", markHref: (tl.querySelector(".userattrs a") || { getAttribute: () => "" }).getAttribute("href") }; };
  const pin = tree[0], kid = pin && pin.data.replies.data.children[0], mod = tree[1];
  const base = { name: "t1_j", author: "y", score: 5, created_utc: 1.7e9, body_html: "<div class=\"md\"><p>hi</p></div>", permalink: "/r/s/comments/a/t/j/", subreddit: "s" };
  return { pin: pin && Object.assign({ data: { stickied: pin.data.stickied, distinguished: pin.data.distinguished, subreddit: pin.data.subreddit } }, out(pin.data)),
    kid: kid && out(kid.data), mod: mod && out(mod.data),
    jsonMod: out(Object.assign({}, base, { stickied: true, distinguished: "moderator" })), jsonAdmin: out(Object.assign({}, base, { distinguished: "admin" })), plain: out(base) };
});
check("a pinned comment (logged out: <shreddit-comment-badges stickied>) says \"stickied comment\" after its time",
  sticky.pin && sticky.pin.data.stickied === true && sticky.pin.data.subreddit === "aviation" && sticky.pin.stickied && sticky.pin.label === "stickied comment" && sticky.pin.labelAfterTime &&
  sticky.pin.author === "author may-blank" && sticky.pin.mark === "", JSON.stringify(sticky.pin));
check("…its reply doesn't (its own badges aren't stickied)", sticky.kid && !sticky.kid.stickied && sticky.kid.label === "", JSON.stringify(sticky.kid));
check("a moderator's comment (logged out: is-mod-distinguished) has the green name and [M], linked to the moderators",
  sticky.mod && sticky.mod.stickied && /\bauthor moderator\b/.test(sticky.mod.author) && sticky.mod.mark === " [M]" && sticky.mod.markHref === "/r/aviation/about/moderators", JSON.stringify(sticky.mod));
check("logged in (JSON): stickied + distinguished moderator → \"stickied comment\" and [M]; an admin's → [A]; a plain comment → neither",
  sticky.jsonMod.stickied && sticky.jsonMod.label === "stickied comment" && sticky.jsonMod.mark === " [M]" && sticky.jsonMod.markHref === "/r/s/about/moderators" &&
  /\bauthor admin\b/.test(sticky.jsonAdmin.author) && sticky.jsonAdmin.mark === " [A]" && !sticky.jsonAdmin.stickied &&
  !sticky.plain.stickied && sticky.plain.label === "" && sticky.plain.mark === "" && sticky.plain.author === "author may-blank", JSON.stringify([sticky.jsonMod, sticky.jsonAdmin, sticky.plain]));
// What else Reddit says about a comment, as old reddit shows it (v3.17.50). Logged out, from the
// thread page (markup seen 2026-12-16 on r/AskHistorians, r/AskReddit): a moderator's comment is
// <shreddit-comment-badges distinguished-as="MODERATOR"> (is-mod-distinguished only sometimes); a
// subreddit that hides new comments' scores sends "1" with <shreddit-comment-action-row
// is-score-hidden>; one Reddit folds (an AutoModerator sticky set to collapse) has `collapsed`;
// "• Edited <faceplate-timeago ts>" and the cake-day picture sit in the comment's own line.
const cmx = await page.evaluate(() => {
  const R = globalThis.ORR_REBUILD;
  const meta = (id, author, extra) => `<div slot="commentMeta"><faceplate-tracker noun="comment_author"><a href="/user/${author}/">${author}</a></faceplate-tracker>${extra.cake ? '<span><img src="https://www.redditstatic.com/shreddit/assets/illustrations/cake-day.svg" alt="Cake icon"></span>' : ""}
    <shreddit-comment-badges thing-id="${id}"${extra.badges || ""}></shreddit-comment-badges> <span aria-hidden="true">•</span>
    <faceplate-tracker noun="comment_time"><a href="/r/AskHistorians/comments/1ylc9u4/comment/${id.slice(3)}/"><faceplate-timeago ts="2026-12-15T14:58:06.836Z"><time>21h ago</time></faceplate-timeago></a></faceplate-tracker>
    ${extra.edited ? `<span aria-hidden="true">•</span><span> Edited <faceplate-timeago ts="${extra.edited}"><time>14h ago</time></faceplate-timeago></span>` : ""}</div>`;
  const row = (id, hidden) => `<shreddit-comment-action-row slot="actionRow" comment-id="${id}" score="1"${hidden ? ' is-score-hidden=""' : ""}></shreddit-comment-action-row>`;
  const html = `<shreddit-comment thingid="t1_auto" author="AutoModerator" score="1" created="2026-12-15T09:28:45.488000+0000" permalink="/r/AskHistorians/comments/1ylc9u4/comment/auto/" depth="0" collapsed="" is-mod-distinguished="">
      ${meta("t1_auto", "AutoModerator", { badges: ' distinguished-as="MODERATOR" locked="" stickied=""' })}<div class="md" slot="comment"><p>Welcome to /r/AskHistorians.</p></div>${row("t1_auto", true)}</shreddit-comment>
    <shreddit-comment thingid="t1_ans" author="AyeBraine" score="1" created="2026-12-15T14:58:06.836000+0000" permalink="/r/AskHistorians/comments/1ylc9u4/comment/ans/" depth="0">
      ${meta("t1_ans", "AyeBraine", { badges: ' distinguished-as="MODERATOR"' })}<div class="md" slot="comment"><p>An answer.</p></div>${row("t1_ans", true)}
      <shreddit-comment thingid="t1_kid" author="baker" score="7" created="2026-12-15T16:00:00.000000+0000" permalink="/r/AskHistorians/comments/1ylc9u4/comment/kid/" depth="1" parentid="t1_ans">
        ${meta("t1_kid", "baker", { cake: true, edited: "2026-12-15T21:49:15.046Z" })}<div class="md" slot="comment"><p>Thanks!</p></div>${row("t1_kid", false)}</shreddit-comment></shreddit-comment>
    <shreddit-comment thingid="t1_adm" author="reddit" score="9" created="2026-12-15T10:00:00.000000+0000" permalink="/r/AskHistorians/comments/1ylc9u4/comment/adm/" depth="0">
      ${meta("t1_adm", "reddit", { badges: ' distinguished-as="ADMIN"' })}<div class="md" slot="comment"><p>Official.</p></div>${row("t1_adm", false)}</shreddit-comment>
    <shreddit-comment thingid="t1_del" author="[deleted]" is-comment-deleted="" collapsed="" score="1" depth="0" permalink="/r/AskHistorians/comments/1ylc9u4/comment/del/">
      ${meta("t1_del", "[deleted]", {})}${row("t1_del", false)}</shreddit-comment>`;
  const tree = R.commentsFromHtml(R.parseHtmlDoc(html), "t3_1ylc9u4");
  const out = (d) => { const w = document.createElement("div"); w.innerHTML = R.buildComment(d, { linkId: "t3_1ylc9u4" }); const t = w.firstElementChild;
    const tl = t.querySelector(":scope > .entry > .tagline"), ex = tl.querySelector("a.expand"), ed = tl.querySelector("time.edited-timestamp");
    return { folded: t.classList.contains("collapsed"), expand: ex.textContent, expanded: ex.getAttribute("aria-expanded"), score: tl.querySelector(".score").textContent,
      dataScore: t.hasAttribute("data-score"), mark: Array.from(tl.querySelectorAll(":scope > .userattrs")).map((u) => u.textContent).join("|"), author: (tl.querySelector(".author") || {}).className || "",
      edited: ed ? { text: ed.textContent, title: ed.getAttribute("title"), afterTime: !!(ed.previousElementSibling && ed.previousElementSibling.matches("time:not(.edited-timestamp)")) } : null,
      cake: !!tl.querySelector(".userattrs .cakeday") }; };
  const pick = (d) => ({ distinguished: d.distinguished, score_hidden: d.score_hidden, collapsed: d.collapsed, edited: d.edited, cake: !!d.author_cakeday });
  const auto = tree[0], ans = tree[1], kid = ans && ans.data.replies.data.children[0], adm = tree[2], del = tree[3];
  const base = { name: "t1_j", author: "y", score: 5, created_utc: 1.7e9, body_html: '<div class="md"><p>hi</p></div>', permalink: "/r/s/comments/a/t/j/", subreddit: "s" };
  const jsonOut = (o) => out(Object.assign({}, base, o));
  return {
    auto: auto && Object.assign(pick(auto.data), out(auto.data)), ans: ans && Object.assign(pick(ans.data), out(ans.data)),
    kid: kid && Object.assign(pick(kid.data), out(kid.data)), adm: adm && Object.assign(pick(adm.data), out(adm.data)), del: del && Object.assign(pick(del.data), out(del.data)),
    jsonFolded: jsonOut({ collapsed: true, collapsed_reason_code: "LOW_SCORE" }), jsonDeleted: jsonOut({ collapsed: true, author: "[deleted]", collapsed_reason_code: "DELETED" }),
    jsonEdited: jsonOut({ edited: 1.7e9 + 3600, author_cakeday: true }), jsonPlain: jsonOut({ edited: false }),
    userComment: (() => { const w = document.createElement("div"); w.innerHTML = R.buildUserComment(Object.assign({}, base, { edited: 1.7e9 + 60, distinguished: "moderator", link_title: "t" }), {});
      return { edited: !!w.querySelector(".tagline time.edited-timestamp"), mod: !!w.querySelector(".tagline a.author.moderator") }; })(),
  };
});
check("logged out: AutoModerator's collapsed, score-hidden sticky → [M] (distinguished-as), \"score hidden\", folded with [+]",
  cmx.auto && cmx.auto.distinguished === "moderator" && cmx.auto.score_hidden === true && cmx.auto.collapsed === true &&
  cmx.auto.folded && cmx.auto.expand === "[+]" && cmx.auto.expanded === "false" && cmx.auto.score === "score hidden" && !cmx.auto.dataScore && cmx.auto.mark === " [M]", JSON.stringify(cmx.auto));
check("logged out: a moderator's answer (distinguished-as, no is-mod-distinguished) has [M], its hidden score isn't \"1 point\", it's open",
  cmx.ans && cmx.ans.distinguished === "moderator" && cmx.ans.score === "score hidden" && !cmx.ans.folded && cmx.ans.expand === "[–]" && cmx.ans.mark === " [M]" &&
  cmx.ans.edited === null && !cmx.ans.cake, JSON.stringify(cmx.ans));
check("logged out: its edited reply has old reddit's * after the time (\"last edited … ago\"), the cake, its own score",
  cmx.kid && cmx.kid.edited && cmx.kid.edited.text === "*" && /^last edited \d+ \w+ ago$/.test(cmx.kid.edited.title) && cmx.kid.edited.afterTime &&
  cmx.kid.cake && cmx.kid.mark === "cake day" && cmx.kid.score === "7 points" && cmx.kid.distinguished === null && !cmx.kid.folded, JSON.stringify(cmx.kid));
check("logged out: an admin's comment (distinguished-as=\"ADMIN\") has [A]", cmx.adm && cmx.adm.distinguished === "admin" && cmx.adm.mark === " [A]" && /\bauthor admin\b/.test(cmx.adm.author), JSON.stringify(cmx.adm));
check("a deleted comment Reddit folds stays open (its replies are what's left)", cmx.del && cmx.del.collapsed === true && !cmx.del.folded && cmx.jsonDeleted && !cmx.jsonDeleted.folded, JSON.stringify([cmx.del, cmx.jsonDeleted]));
check("logged in (JSON): collapsed → folded with [+]; edited → *; author_cakeday → the cake; neither on a plain comment",
  cmx.jsonFolded.folded && cmx.jsonFolded.expand === "[+]" && cmx.jsonEdited.edited && /^last edited \d+ years? ago$/.test(cmx.jsonEdited.edited.title) &&
  cmx.jsonEdited.cake && !cmx.jsonPlain.edited && !cmx.jsonPlain.cake && !cmx.jsonPlain.folded, JSON.stringify([cmx.jsonFolded, cmx.jsonEdited, cmx.jsonPlain]));
check("a user page's comment: the * when edited, the green name when a moderator's", cmx.userComment.edited && cmx.userComment.mod, JSON.stringify(cmx.userComment));

// Posts: a poll's choices (logged out, <shreddit-post-poll>; logged in, poll_data — with counts
// once voting closed), the share of votes that were up (upvote-ratio / upvote_ratio) in old
// reddit's box beside the thread, OC, edited, flair css classes, the suggested sort, contest mode.
const pst = await page.evaluate(() => {
  const R = globalThis.ORR_REBUILD;
  const soon = new Date(Date.now() + 26 * 3600e3).toISOString().replace("Z", "000+0000");
  const html = `<shreddit-post id="t3_1ylud99" post-type="poll" permalink="/r/polls/comments/1ylud99/is_switch_hiding/" content-href="https://www.reddit.com/r/polls/comments/1ylud99/is_switch_hiding/"
      subreddit-name="polls" domain="self.polls" post-title="Is switch hiding cheating?" author="q" score="1200" upvote-ratio="0.9164989939637826" comment-count="40" created-timestamp="2026-12-15T23:19:13.067000+0000">
    <shreddit-post-poll post-id="t3_1ylud99"><div><span> Closes <faceplate-timeago ts="${soon}"></faceplate-timeago></span><span>• <faceplate-number number="2512" pretty=""></faceplate-number> total votes</span></div>
    <div><faceplate-tracker noun="text"><faceplate-radio-input name="poll" value="33948811">Yes</faceplate-radio-input></faceplate-tracker><faceplate-tracker noun="text"><faceplate-radio-input name="poll" value="33948812">No</faceplate-radio-input></faceplate-tracker><faceplate-tracker noun="text"><faceplate-radio-input name="poll" value="33948813">results</faceplate-radio-input></faceplate-tracker></div>
    <div><button disabled><span>Vote</span></button></div></shreddit-post-poll></shreddit-post>`;
  const d = R.postFromShreddit(R.parseHtmlDoc(html).querySelector("shreddit-post"));
  const box = (h) => { const w = document.createElement("div"); w.innerHTML = h; return w; };
  const exp = R.postExpando(d);
  const ew = box(exp ? exp.html : "");
  const pollOut = (w) => ({ options: Array.from(w.querySelectorAll(".orr-poll-option .orr-poll-text"), (x) => x.textContent), counts: Array.from(w.querySelectorAll(".orr-poll-count"), (x) => x.textContent),
    bars: w.querySelectorAll(".orr-poll-bar").length, meta: (w.querySelector(".orr-poll-meta") || {}).textContent || "", vote: !!w.querySelector(".orr-poll-meta a[href$='/#orr-native']"), mine: (w.querySelector(".orr-poll-mine .orr-poll-text") || {}).textContent || "" });
  const closed = { name: "t3_p", id: "p", is_self: true, selftext_html: '<div class="md"><p>Which?</p></div>', permalink: "/r/polls/comments/p/x/",
    poll_data: { voting_end_timestamp: Date.now() - 3 * 86400e3, total_vote_count: 10, user_selection: "2", options: [{ id: "1", text: "A", vote_count: 6 }, { id: "2", text: "B", vote_count: 4 }] } };
  const cw = box(R.postExpando(closed).html);
  const li = box(R.linkInfoHtml(Object.assign({}, d, { created_utc: 1765000000 })));
  const liHidden = box(R.linkInfoHtml({ id: "abc", created_utc: 1765000000, score: 5, hide_score: true }));
  const item = box(R.buildItem({ name: "t3_i", id: "i", title: "T", author: "a", subreddit: "s", permalink: "/r/s/comments/i/t/", created_utc: 1.7e9, edited: 1.7e9 + 7200,
    is_original_content: true, author_cakeday: true, link_flair_text: "Team", link_flair_css_class: "team-x bad\"class", author_flair_css_class: "logo", author_flair_text: "", url: "https://example.com/", domain: "example.com", score: 3, num_comments: 0 }, {}));
  const page = (post, sort) => box(R.buildCommentsBody([{ data: { children: [{ kind: "t3", data: post }] } }, { data: { children: [] } }], { sort }).inner);
  const qa = Object.assign({}, closed, { name: "t3_q", id: "q", subreddit: "IAmA", title: "AMA", score: 50, upvote_ratio: 0.8, created_utc: 1765000000, suggested_sort: "qa" });
  const sortOf = (w) => ({ bold: (w.querySelector(".commentarea .menuarea a[style*='bold']") || {}).textContent, suggested: !!w.querySelector(".commentarea .menuarea .orr-suggested-sort"),
    linkinfo: !!w.querySelector(".side .linkinfo"), contest: !!w.querySelector(".commentarea .orr-contest-mode") });
  return {
    d: { is_self: d.is_self, ratio: d.upvote_ratio, poll: d.poll_data && { n: d.poll_data.options.length, total: d.poll_data.total_vote_count, ends: d.poll_data.voting_end_timestamp > Date.now() } },
    exp: exp && exp.type, open: pollOut(ew), closed: Object.assign(pollOut(cw), { text: !!cw.querySelector(".md p") }),
    li: { text: Array.from(li.querySelectorAll(".linkinfo > div"), (x) => x.textContent.replace(/\s+/g, " ").trim()).join(" "), short: (li.querySelector(".shortlink input") || {}).value || "", time: !!li.querySelector(".date time[datetime][title]") },
    liHidden: { score: !!liHidden.querySelector(".score"), short: (liHidden.querySelector(".shortlink input") || {}).value || "" },
    item: { oc: (item.querySelector(".tagline .oc-tag") || {}).textContent || "", ocFirst: !!item.querySelector(".tagline > .oc-tag:first-child"),
      edited: !!item.querySelector(".tagline time + time.edited-timestamp"), cake: !!item.querySelector(".tagline .userattrs .cakeday"),
      thing: item.firstElementChild.className, flair: (item.querySelector(".tagline .flair") || {}).className || "" },
    qa: sortOf(page(qa)), qaAsked: sortOf(page(qa, "new")), plain: sortOf(page(Object.assign({}, qa, { suggested_sort: null }))), random: sortOf(page(Object.assign({}, qa, { suggested_sort: "random", contest_mode: true }))),
    sug: [R.suggestedSortOf({ suggested_sort: "confidence" }), R.suggestedSortOf({ suggested_sort: "QA" }), R.suggestedSortOf({ suggested_sort: "live" }), R.suggestedSortOf(null)],
  };
});
check("logged out: a poll post (<shreddit-post-poll>) is a self post with its choices, total and closing time; upvote-ratio read",
  pst.d.is_self && Math.abs(pst.d.ratio - 0.9165) < 1e-3 && pst.d.poll && pst.d.poll.n === 3 && pst.d.poll.total === 2512 && pst.d.poll.ends, JSON.stringify(pst.d));
check("…its box lists the choices (no counts logged out), \"2,512 votes · voting closes in 1 day · vote on Reddit ↗\"",
  pst.exp === "selftext" && pst.open.options.join("|") === "Yes|No|results" && pst.open.counts.length === 0 && pst.open.bars === 0 &&
  /^2,512 votes · voting closes in 1 day · vote on Reddit/.test(pst.open.meta) && pst.open.vote, JSON.stringify(pst.open));
check("a closed poll (JSON, counts sent): the post's text, then bars, \"6 (60%)\", your vote marked, \"voting closed 3 days ago\", no vote link",
  pst.closed.text && pst.closed.options.join("|") === "A|B" && pst.closed.counts.join("|") === "6 (60%)|4 (40%)" && pst.closed.bars === 2 && pst.closed.mine === "B" &&
  /^10 votes · voting closed 3 days ago$/.test(pst.closed.meta) && !pst.closed.vote, JSON.stringify(pst.closed));
check("old reddit's box beside a thread: the day it was posted, \"1,200 points (92% upvoted)\", the short link",
  /^this post was submitted on \d+ \w{3} 2025 1,200 points \(92% upvoted\) shortlink:$/.test(pst.li.text) && pst.li.short === "https://redd.it/1ylud99" && pst.li.time &&
  !pst.liHidden.score && pst.liHidden.short === "https://redd.it/abc", JSON.stringify([pst.li, pst.liHidden]));
check("a post: OC first in its line, * after its time when edited, the cake, flair css classes (only plain ones) for the subreddit's stylesheet",
  pst.item.oc === "OC" && pst.item.ocFirst && pst.item.edited && pst.item.cake && /\blinkflair linkflair-team-x\b/.test(pst.item.thing) && !/bad/.test(pst.item.thing) &&
  pst.item.flair === "flair flair-logo", JSON.stringify(pst.item));
check("the thread's suggested sort is the one marked, \"(suggested)\", when none was asked for; an asked one wins; contest mode says so",
  pst.qa.bold === "qa" && pst.qa.suggested && pst.qa.linkinfo && pst.qaAsked.bold === "new" && !pst.qaAsked.suggested &&
  pst.plain.bold === "best" && !pst.plain.suggested && pst.random.bold === "best" && !pst.random.suggested && pst.random.contest && !pst.qa.contest &&
  pst.sug.join("|") === "best|qa||", JSON.stringify([pst.qa, pst.qaAsked, pst.plain, pst.random, pst.sug]));
// A closed poll, logged out (r/polls 1yfaw3l, 2026-12-16): "Poll closed", the total, then each
// choice's text over its bar with its own count.
const closedPoll = await page.evaluate(() => {
  const R = globalThis.ORR_REBUILD;
  const opt = (text, pct, n) => `<div> <!-- Option text on top --> <div> <span>${text}</span> </div> <!-- Progress bar and vote count on bottom --> <div> <div>
    <rpl-tooltip content="1122 votes from core contributors" placement="bottom-start" trigger="hover"> <div style="width: ${pct}%;"> <div style="width: 73.2%;"></div> </div> </rpl-tooltip> </div>
    <div> <faceplate-number number="${n}" pretty=""></faceplate-number> </div> </div> </div>`;
  const html = `<shreddit-post id="t3_1yfaw3l" post-type="poll" permalink="/r/polls/comments/1yfaw3l/x/" subreddit-name="polls" domain="self.polls" post-title="Q" author="q" score="10" created-timestamp="2026-12-01T10:00:00.000000+0000">
    <shreddit-post-poll post-id="t3_1yfaw3l"> <div> <span>Poll closed</span> <span> <faceplate-number number="3510" pretty=""></faceplate-number> votes </span> </div>
    <div> ${opt("Yes", 43.6, 1531)} ${opt("No", 56.4, 1979)} </div> </shreddit-post-poll></shreddit-post>`;
  const d = R.postFromShreddit(R.parseHtmlDoc(html).querySelector("shreddit-post"));
  const w = document.createElement("div"); w.innerHTML = (R.postExpando(d) || {}).html || "";
  return { poll: d.poll_data, options: Array.from(w.querySelectorAll(".orr-poll-text"), (x) => x.textContent), counts: Array.from(w.querySelectorAll(".orr-poll-count"), (x) => x.textContent),
    bars: w.querySelectorAll(".orr-poll-bar").length, meta: (w.querySelector(".orr-poll-meta") || {}).textContent || "", vote: !!w.querySelector(".orr-poll-meta a") };
});
check("logged out: a closed poll's results — each choice with its count and share, \"3,510 votes · voting closed\", no vote link",
  closedPoll.poll && closedPoll.poll.orr_closed && closedPoll.options.join("|") === "Yes|No" && closedPoll.counts.join("|") === "1,531 (44%)|1,979 (56%)" && closedPoll.bars === 2 &&
  closedPoll.meta === "3,510 votes · voting closed" && !closedPoll.vote, JSON.stringify(closedPoll));
// Record maps are trimmed to their newest entries by each entry's own time, not by key order
// (Chromium's storage hands a map back with its keys sorted: the lowest ids, the oldest posts,
// would go first). Collapsed comments: { t, ids }, or (before v3.17.53) a bare list of ids.
const capped = await page.evaluate(() => {
  const R = globalThis.ORR_REBUILD;
  // ids in sorted order, as Chromium returns them; the lowest ids are the ones read last
  const threads = { t3_a1: { t: 900, c: 1 }, t3_a2: { t: 800, c: 1, p: "x/y" }, t3_a3: 100, t3_a4: { t: 50, c: 2 }, t3_a5: { t: 700, c: 3 } };
  R.capRecords(threads, 3);
  const seen = { t3_b1: 30, t3_b2: 20, t3_b3: 10 };
  R.capRecords(seen, 3); // (at the cap: nothing goes)
  const coll = { t3_c1: ["t1_x"], t3_c2: { t: 500, ids: ["t1_y"] }, t3_c3: ["t1_z"], t3_c4: { t: 400, ids: ["t1_w"] } };
  R.capRecords(coll, 3); // (the bare lists have no time: the first of them goes)
  return { threads: Object.keys(threads), seen: Object.keys(seen), coll: Object.keys(coll),
    ids: [R.collapsedIds(["t1_a", 5, "t1_b"]), R.collapsedIds({ t: 1, ids: ["t1_c"] }), R.collapsedIds(null), R.collapsedIds({ t: 1 })] };
});
check("record maps keep their newest entries by each one's time, not their key order; collapsed comments read both shapes",
  capped.threads.join() === "t3_a1,t3_a2,t3_a5" && capped.seen.join() === "t3_b1,t3_b2,t3_b3" && capped.coll.join() === "t3_c2,t3_c3,t3_c4" &&
  JSON.stringify(capped.ids) === JSON.stringify([["t1_a", "t1_b"], ["t1_c"], [], []]), JSON.stringify(capped));
// Logged out, a wiki page comes from Reddit's own page for it (the .json is refused): its
// <div class="md wiki"> as old reddit rendered it, wiki_ heading ids kept (its #wiki_… links go
// there), and "Last revised by" under it (markup as seen on r/zlibrary/wiki/index/access, 2026-12-19).
const wiki = await page.evaluate(() => {
  const R = globalThis.ORR_REBUILD;
  const html = `<div class="flex flex-col gap-md"><shreddit-title title="r/orrtest Guide"></shreddit-title><div id="subreddit-wiki-header"><a href="/r/orrtest">r/orrtest</a></div>
    <div><div class="rounded-2"></div><!-- SC_OFF --><div class="md wiki"><h1 id="wiki_first_part">First part</h1>
    <p>Some text with <a href="https://www.reddit.com/r/orrtest/wiki/index/access/#wiki_second_part" rel="nofollow">a link down</a>, <a href="javascript:alert(1)">a bad one</a>
    and <a href="https://example.com/" rel="nofollow noopener" target="_blank">an outside one</a>.</p>
    <h2 id="wiki_second.27s_part">Second's part</h2><img src="x" onerror="alert(1)"><script>alert(1)</script><h3 id="header">not a wiki id</h3>
    <table><tr><td align="center">cell</td></tr></table><ol start="3"><li>three</li></ol></div><!-- SC_ON --> <script nonce="" src="https://embed.reddit.com/widgets.js" defer=""></script>
    <hr class="my-lg"><span class="text-neutral-content-weak font-semibold">
    Last revised by <a rpl="" class="x" href="/user/some_mod/">some_mod</a>
    <faceplate-timeago ts="2026-11-12T17:09:59.000000+0000"><time datetime="2026-11-12T17:09:59.000Z">1 month ago</time></faceplate-timeago></span></div></div>`;
  const j = R.wikiFromHtml(R.parseHtmlDoc(html));
  const none = R.wikiFromHtml(R.parseHtmlDoc("<div><p>This wiki page is private</p></div>"));
  const built = R.buildWikiPage({ scope: "wiki", sub: "orrtest", page: "index/access", basePath: "/r/orrtest/wiki/index/access/" }, j, {});
  const w = document.createElement("div"); w.innerHTML = built.inner;
  const md = w.querySelector(".wiki-page-content .md");
  return { d: j && Object.assign({}, j.data, { content_html: undefined }), none,
    ids: Array.from(md.querySelectorAll("h1,h2,h3"), (h) => h.tagName + "#" + (h.id || "")),
    links: Array.from(md.querySelectorAll("a"), (a) => a.getAttribute("href")), imgs: md.querySelectorAll("img").length, scripts: w.querySelectorAll("script").length,
    td: (md.querySelector("td") || {}).outerHTML || "", ol: (md.querySelector("ol") || {}).outerHTML || "",
    revised: (w.querySelector(".orr-wiki-revised") || {}).textContent || "", by: (w.querySelector(".orr-wiki-revised a.author") || {}).outerHTML || "",
    plain: R.cleanMd(R.parseHtmlDoc('<div><h1 id="wiki_x">x</h1></div>').body.firstChild) };
});
check("logged out: a wiki page from Reddit's own page — its content with the wiki_ heading ids, nothing unsafe, \"revision by\" whom and when; no wiki on the page: null",
  wiki.d && wiki.d.revision_by && wiki.d.revision_by.data.name === "some_mod" && wiki.d.revision_date === Date.parse("2026-11-12T17:09:59Z") / 1000 && wiki.none === null &&
  wiki.ids.join() === "H1#wiki_first_part,H2#wiki_second.27s_part,H3#" &&
  JSON.stringify(wiki.links) === JSON.stringify(["https://www.reddit.com/r/orrtest/wiki/index/access/#wiki_second_part", null, "https://example.com/"]) &&
  wiki.imgs === 0 && wiki.scripts === 0 && wiki.td === '<td align="center">cell</td>' && wiki.ol === '<ol start="3"><li>three</li></ol>' &&
  /^revision by some_mod \d+ months? ago$/.test(wiki.revised) && wiki.by === '<a class="author" href="/user/some_mod/">some_mod</a>' &&
  wiki.plain === "<h1>x</h1>", JSON.stringify(wiki));
// Reddit's added search links (markup from r/NoStupidQuestions, 2026-12-20): a phrase in a comment
// linked to a Reddit search, inside <search-telemetry-tracker view-events="post_detail/view/highlight">.
// cleanMd keeps both wrappers with only their view-events / click-events (not the tracking data);
// with the option on (the default) the link becomes plain text inside them, and comes back when it's
// switched off. A link the author wrote, even to a search, is left alone.
const terms = await page.evaluate(() => {
  const R = globalThis.ORR_REBUILD;
  const html = `<div id="x"><p>She is <search-telemetry-tracker data-faceplate-tracking-context="{&quot;action_info&quot;:{&quot;reason&quot;:&quot;SEARCH_KEYWORD&quot;}}" view-events="post_detail/view/highlight"><!-- c --><search-telemetry-tracker data-faceplate-tracking-context="{&quot;search&quot;:{&quot;query&quot;:&quot;Eileen Gu Chinese by convenience&quot;}}" click-events="search/click/full_search_button"><a rpl="" class="border-dotted" href="/search/?q=Eileen+Gu+Chinese+by+convenience&amp;cId=17f7&amp;iId=1d95">Chinese by convenience<span class="ms-2xs align-middle"><svg icon-name="search"><path d="m1"></path></svg></span></a><!----></search-telemetry-tracker><!----></search-telemetry-tracker>, see <a href="/search/?q=own+link">my search</a> and <search-telemetry-tracker view-events="x&quot; onclick=&quot;alert(1)"><a href="/r/a">a</a></search-telemetry-tracker>.</p></div>`;
  const cleaned = R.cleanMd(R.parseHtmlDoc(html).getElementById("x"));
  const box = document.createElement("div");
  box.innerHTML = `<div class="md">${cleaned}</div>`;
  document.body.appendChild(box);
  const state = () => ({ links: Array.from(box.querySelectorAll("a"), (a) => a.getAttribute("href")), text: box.textContent,
    wrapped: box.querySelectorAll('search-telemetry-tracker[view-events="post_detail/view/highlight"] > search-telemetry-tracker[click-events="search/click/full_search_button"]').length });
  R.setPlainSearchTerms(true); R.fixBodyLinks(box); const on = state();
  R.setPlainSearchTerms(false); R.plainSearchTerms(box); const off = state();
  R.setPlainSearchTerms(true); R.plainSearchTerms(box); const again = state();
  box.remove();
  return { cleaned, on, off, again };
});
check("Reddit's added search links: wrappers kept without their tracking data; plain text with the option on, back as links when it's off; an author's own search link stays",
  !/data-faceplate|onclick|svg|rpl|cId=1|border-dotted/.test(terms.cleaned.replace(/cId=17f7/, "")) &&
  /<search-telemetry-tracker view-events="post_detail\/view\/highlight"><search-telemetry-tracker click-events="search\/click\/full_search_button"><a href="\/search\/\?q=Eileen\+Gu\+Chinese\+by\+convenience&amp;cId=17f7&amp;iId=1d95">Chinese by convenience<span><\/span><\/a><\/search-telemetry-tracker><\/search-telemetry-tracker>/.test(terms.cleaned) &&
  /<search-telemetry-tracker><a href="\/r\/a">a<\/a><\/search-telemetry-tracker>/.test(terms.cleaned) &&
  JSON.stringify(terms.on.links) === JSON.stringify(["/search/?q=own+link", "/r/a"]) && terms.on.wrapped === 1 &&
  terms.on.text === "She is Chinese by convenience, see my search and a." &&
  JSON.stringify(terms.off.links) === JSON.stringify(["/search/?q=Eileen+Gu+Chinese+by+convenience&cId=17f7&iId=1d95", "/search/?q=own+link", "/r/a"]) && terms.off.wrapped === 1 &&
  terms.off.text === terms.on.text && JSON.stringify(terms.again) === JSON.stringify(terms.on), JSON.stringify(terms));
// A profile marked mature, logged out (u/Whombrillow, 2026-12-20): its feed is empty, and Reddit's
// page for it opens with a blocking "Mature Content … please log in to confirm your age" dialog
// (markup as seen then). Logged out, the profile says so, with a link to log in and come back;
// logged in, or an empty profile without that dialog, the old text.
const hid = await page.evaluate(() => {
  const R = globalThis.ORR_REBUILD;
  const text = (html) => { const d = document.createElement("div"); d.innerHTML = html; const t = d.querySelector("#siteTable"); return { text: t.textContent.replace(/\s+/g, " ").trim(), login: (t.querySelector("a[href^='/login/']") || {}).outerHTML || "" }; };
  const empty = { kind: "Listing", data: { children: [], after: null }, orr_emptyText: "there doesn't seem to be anything here — u/Whombrillow may keep their posts hidden" };
  const over = ORR.isUserRoute(new URL("https://www.reddit.com/user/Whombrillow/"));
  const coms = ORR.isUserRoute(new URL("https://www.reddit.com/user/Whombrillow/comments/"));
  const gate = `<div id="empty-feed-content"><div>u/Whombrillow likes to keep their posts hidden, but check out their stats to learn more about them.</div></div>
    <configured-xpromo-modal data-faceplate-tracking-context="{&quot;action_info&quot;:{},&quot;experience&quot;:{&quot;name&quot;:&quot;nsfw_blocking_desktop&quot;}}"><rpl-dialog blocking><template>
    <rpl-modal-card><h3 slot="title"><span>Mature Content</span></h3><p><span>This page may contain sensitive or adult content that’s not for everyone. To view it, please log in to confirm your age.</span></p></rpl-modal-card></template></rpl-dialog></configured-xpromo-modal>`;
  const plain = `<div id="empty-feed-content"><div>u/someone likes to keep their posts hidden, but check out their stats to learn more about them.</div></div>
    <configured-xpromo-modal data-faceplate-tracking-context="{&quot;experience&quot;:{&quot;name&quot;:&quot;app_download_desktop&quot;}}"></configured-xpromo-modal>`;
  return {
    gated: R.ageGatedFromHtml(R.parseHtmlDoc(gate)), notGated: R.ageGatedFromHtml(R.parseHtmlDoc(plain)),
    out: text(R.buildUserPage(over, Object.assign({ orr_ageLogin: true }, empty), { me: null }).inner),
    outComments: text(R.buildUserPage(coms, Object.assign({ orr_ageLogin: true }, empty), { me: null }).inner),
    loggedIn: text(R.buildUserPage(over, Object.assign({ orr_ageLogin: true }, empty), { me: { name: "someone" } }).inner),
    notAdult: text(R.buildUserPage(over, Object.assign({ orr_ageLogin: false }, empty), { me: null }).inner),
  };
});
check("a profile marked mature, logged out: \"log in to confirm your age\" (back to the profile); logged in or not marked: the old text",
  hid.gated === true && hid.notGated === false &&
  hid.out.text === "u/Whombrillow's profile may contain sensitive or adult content. To see it, log in to confirm your age." &&
  hid.out.login === '<a href="/login/?dest=https%3A%2F%2Fwww.reddit.com%2Fuser%2FWhombrillow%2F" class="login-required">log in</a>' &&
  hid.outComments.text === hid.out.text && /dest=https%3A%2F%2Fwww\.reddit\.com%2Fuser%2FWhombrillow%2Fcomments%2F"/.test(hid.outComments.login) &&
  hid.loggedIn.text === "there doesn't seem to be anything here — u/Whombrillow may keep their posts hidden" && !hid.loggedIn.login &&
  hid.notAdult.text === hid.loggedIn.text && !hid.notAdult.login, JSON.stringify(hid));
console.log(fail ? `\n${fail} FAILED` : "\nALL PASS");
await browser.close();
process.exit(fail ? 1 : 0);
