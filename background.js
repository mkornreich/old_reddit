"use strict";

// Inline previews for Bluesky, Twitter/X, and Giphy content that Reddit's own
// page CSP blocks as cross-origin iframes, or (for Giphy) that connect-src
// blocks fetching directly from the content script — see issue #20. Modifying
// the CSP itself doesn't work: Firefox always merges an extension's CSP edit
// with the original (by design, to stop extensions loosening a page's policy
// — see https://bugzilla.mozilla.org/show_bug.cgi?id=1462989), and Chrome's
// MV3 replacement (declarativeNetRequest) can only overwrite a header
// wholesale, not extend it. So instead we never embed a cross-origin iframe for
// these at all: fetch the post from each platform's own service (see PLATFORMS)
// and hand the content script the fields it needs to render the post as its OWN
// same-origin DOM. That fetch has to happen here, not in the content script — a
// content-script fetch is also bound by the page's CSP connect-src, which only
// allows *.giphy.com (subdomains), not the bare giphy.com domain the oEmbed
// endpoint is actually on, and doesn't list the other hosts at all.
//
// We deliberately return STRUCTURED DATA, never the provider's raw HTML, so the
// content script can rebuild the preview with textContent + scheme-validated
// attributes and never inject third-party markup into the logged-in reddit.com
// origin (see rebuild.js renderOembedNode).
//
// Twitch clips and Imgur galleries don't get this treatment: Twitch has no
// public oEmbed endpoint (RES doesn't solve that one either — it still just
// embeds a plain iframe, which Reddit's CSP blocks the same way ours would),
// and a working Imgur fix means calling Imgur's own API, which needs a
// registered API client ID — a manual, one-time setup step for whoever runs
// this, not something to hardcode. Both just get an "open externally" link.

const isFirefox = typeof browser !== "undefined";
const api = isFirefox ? browser : chrome;

// Per platform: the optional host permissions it needs (the first is the one that
// says it's enabled; Twitter/X's second is only for its fallback), a display label,
// a guard that the href really belongs to the platform, and fetch(href) → a SAFE
// structured descriptor the content script renders natively (renderOembedNode).
//
// Bluesky and Twitter/X give a whole post (kind "post"): author, text, pictures,
// video, link card, a quoted post. Bluesky from its public API (official, no key);
// Twitter/X from cdn.syndication.twimg.com, what Twitter's own embed widget reads
// (undocumented, so when it fails: Twitter's oEmbed, text only). Every field is
// picked and checked here: text is plain text, split into segments whose links are
// http(s) only; pictures, video and avatars must come from the platform's own media
// hosts (MEDIA_HOSTS) over https; nothing else of the response reaches the page.
// Only the quote fallback (kind "quote") passes oEmbed `html`, which the content
// script reads inertly (never injected) for its text.
const MEDIA_HOSTS = {
  bluesky: ["cdn.bsky.app", "video.bsky.app"],
  twitter: ["pbs.twimg.com", "video.twimg.com"],
};
const str = (v, max) => (typeof v === "string" ? v.slice(0, max || 300) : "");
const num = (v) => (Number.isFinite(v) ? v : null);
function mediaUrl(u, platform) {
  try {
    const p = new URL(String(u));
    return p.protocol === "https:" && MEDIA_HOSTS[platform].includes(p.hostname) ? p.href : null;
  } catch (e) { return null; }
}
function linkUrl(u) {
  try {
    const p = new URL(String(u));
    return p.protocol === "https:" || p.protocol === "http:" ? p.href : null;
  } catch (e) { return null; }
}
async function getJson(url) {
  const res = await fetch(url, { credentials: "omit", referrerPolicy: "no-referrer" });
  if (!res.ok) throw new Error("request failed: " + res.status);
  return res.json();
}
// Text and its links ([{s, e, h, t?}], offsets into `units`) → [{ t, h? }] in order.
function segmentsOf(units, spans, join) {
  const out = [];
  let pos = 0;
  spans.filter((sp) => Number.isInteger(sp.s) && Number.isInteger(sp.e) && sp.s >= 0 && sp.e <= units.length && sp.s < sp.e)
    .sort((a, b) => a.s - b.s)
    .forEach((sp) => {
      if (sp.s < pos) return; // (overlapping)
      if (sp.s > pos) out.push({ t: join(units.slice(pos, sp.s)) });
      out.push({ t: sp.t || join(units.slice(sp.s, sp.e)), h: sp.h });
      pos = sp.e;
    });
  if (pos < units.length) out.push({ t: join(units.slice(pos)) });
  return out.filter((sg) => sg.t).slice(0, 300);
}

// ---- Bluesky (public.api.bsky.app) ----
const BSKY_RE = /^https?:\/\/(?:www\.)?bsky\.app\/profile\/([^/?#]+)\/post\/([A-Za-z0-9._~:-]{1,64})/i;
const BSKY_ACTOR_RE = /^(?:did:[a-z]+:[A-Za-z0-9._:%-]{1,200}|[A-Za-z0-9][A-Za-z0-9.-]{0,252})$/;
const BSKY_ADULT = /^(porn|sexual|nudity|graphic-media|gore)$/;
function bskySegments(text, facets) {
  const dec = new TextDecoder();
  const bytes = new TextEncoder().encode(str(text, 5000));
  const spans = (Array.isArray(facets) ? facets : []).map((f) => {
    const feat = f && Array.isArray(f.features) ? f.features[0] : null;
    const type = (feat && feat.$type) || "";
    let h = null;
    if (type === "app.bsky.richtext.facet#link") h = linkUrl(feat.uri);
    else if (type === "app.bsky.richtext.facet#mention" && /^did:[a-z]+:[A-Za-z0-9._:%-]+$/.test(feat.did || "")) h = "https://bsky.app/profile/" + feat.did;
    else if (type === "app.bsky.richtext.facet#tag" && typeof feat.tag === "string") h = "https://bsky.app/hashtag/" + encodeURIComponent(feat.tag.slice(0, 100));
    return h && f.index ? { s: f.index.byteStart, e: f.index.byteEnd, h } : null;
  }).filter(Boolean);
  return segmentsOf(bytes, spans, (b) => dec.decode(b));
}
function bskyAuthor(a) {
  a = a || {};
  const handle = /^[A-Za-z0-9.-]{1,253}$/.test(a.handle || "") ? a.handle : "";
  return {
    name: str(a.displayName, 100), handle,
    avatar: mediaUrl(a.avatar, "bluesky"),
    url: handle ? "https://bsky.app/profile/" + handle : null,
  };
}
function bskyPostUrl(uri, handle) {
  const m = /^at:\/\/([^/]+)\/app\.bsky\.feed\.post\/([A-Za-z0-9._~:-]+)$/.exec(String(uri || ""));
  if (!m) return null;
  const who = handle || m[1];
  return BSKY_ACTOR_RE.test(who) ? "https://bsky.app/profile/" + who + "/post/" + m[2] : null;
}
function bskyNsfw(labels) {
  return Array.isArray(labels) && labels.some((l) => l && BSKY_ADULT.test(l.val || ""));
}
function bskyEmbed(view, depth) {
  const out = {};
  const t = (view && view.$type) || "";
  if (t === "app.bsky.embed.images#view" && Array.isArray(view.images)) {
    out.images = view.images.slice(0, 4).map((im) => ({
      src: mediaUrl(im.thumb, "bluesky"), full: mediaUrl(im.fullsize, "bluesky"), alt: str(im.alt, 1000),
      w: num(im.aspectRatio && im.aspectRatio.width), h: num(im.aspectRatio && im.aspectRatio.height),
    })).filter((im) => im.src);
  } else if (t === "app.bsky.embed.video#view") {
    // (HLS, which neither browser nor dash.js plays here: its picture, linking to the post)
    out.videoLink = { poster: mediaUrl(view.thumbnail, "bluesky"), alt: str(view.alt, 1000),
      w: num(view.aspectRatio && view.aspectRatio.width), h: num(view.aspectRatio && view.aspectRatio.height) };
  } else if (t === "app.bsky.embed.external#view" && view.external) {
    const url = linkUrl(view.external.uri);
    if (url) out.card = { url, title: str(view.external.title, 300), description: str(view.external.description, 500), thumb: mediaUrl(view.external.thumb, "bluesky") };
  } else if (t === "app.bsky.embed.record#view") {
    if (!depth) out.quote = bskyRecord(view.record);
  } else if (t === "app.bsky.embed.recordWithMedia#view") {
    Object.assign(out, bskyEmbed(view.media, depth));
    if (!depth && view.record) out.quote = bskyRecord(view.record.record);
  }
  return out;
}
// A quoted post (one level: its own quote isn't shown).
function bskyRecord(r) {
  const t = (r && r.$type) || "";
  if (t !== "app.bsky.embed.record#viewRecord") return /#view(NotFound|Blocked|Detached)$/.test(t) ? { unavailable: true } : null;
  const v = r.value || {};
  const out = {
    author: bskyAuthor(r.author), segments: bskySegments(v.text, v.facets), created: str(v.createdAt, 40),
    url: bskyPostUrl(r.uri, r.author && r.author.handle), nsfw: bskyNsfw(r.labels),
  };
  if (Array.isArray(r.embeds) && r.embeds[0]) Object.assign(out, bskyEmbed(r.embeds[0], 1));
  return out;
}
async function fetchBluesky(href) {
  const m = BSKY_RE.exec(href);
  const actor = m && decodeURIComponent(m[1]);
  if (!m || !BSKY_ACTOR_RE.test(actor)) throw new Error("not a Bluesky post");
  const uri = "at://" + actor + "/app.bsky.feed.post/" + m[2];
  const data = await getJson("https://public.api.bsky.app/xrpc/app.bsky.feed.getPostThread?depth=0&parentHeight=0&uri=" + encodeURIComponent(uri));
  const p = data && data.thread && data.thread.post;
  if (!p || !p.record) throw new Error("post unavailable");
  const out = {
    kind: "post", platform: "bluesky",
    author: bskyAuthor(p.author), segments: bskySegments(p.record.text, p.record.facets), created: str(p.record.createdAt, 40),
    url: bskyPostUrl(p.uri, p.author && p.author.handle), nsfw: bskyNsfw(p.labels),
    counts: { replies: num(p.replyCount), reposts: num(p.repostCount), likes: num(p.likeCount) },
  };
  return Object.assign(out, bskyEmbed(p.embed, 0));
}

// ---- Twitter/X (cdn.syndication.twimg.com, as Twitter's own embed reads it) ----
const TWEET_RE = /^https?:\/\/(?:[\w-]+\.)*(?:twitter\.com|x\.com)\/[^/]+\/status\/(\d{1,25})/i;
// (the token Twitter's embed computes from the id)
const tweetToken = (id) => ((Number(id) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, "");
const unescapeTweet = (s) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
function tweetSegments(tw) {
  const cps = Array.from(str(tw.text, 5000));
  const r = Array.isArray(tw.display_text_range) ? tw.display_text_range : [];
  const from = Number.isInteger(r[0]) ? Math.max(0, r[0]) : 0;
  let to = Number.isInteger(r[1]) ? Math.min(cps.length, r[1]) : cps.length;
  // the t.co link standing for the tweet's own pictures/video, at the end (older tweets
  // don't leave it out of display_text_range): the media shows anyway
  const mediaLinks = (Array.isArray(tw.mediaDetails) ? tw.mediaDetails : []).map((m) => m && m.url).filter((u) => typeof u === "string" && u);
  for (let cut = true; cut;) {
    cut = false;
    const shown = cps.slice(from, to).join("").replace(/\s+$/, "");
    const hit = mediaLinks.find((u) => shown.endsWith(u));
    if (hit) { to = from + Array.from(shown).length - Array.from(hit).length; cut = true; }
  }
  while (to > from && /\s/.test(cps[to - 1])) to--;
  const e = tw.entities || {};
  const spans = [];
  (Array.isArray(e.urls) ? e.urls : []).forEach((u) => {
    const h = linkUrl(u.expanded_url);
    if (h && Array.isArray(u.indices)) spans.push({ s: u.indices[0], e: u.indices[1], h, t: str(u.display_url, 200) || h });
  });
  (Array.isArray(e.user_mentions) ? e.user_mentions : []).forEach((u) => {
    if (/^\w{1,15}$/.test(u.screen_name || "") && Array.isArray(u.indices)) spans.push({ s: u.indices[0], e: u.indices[1], h: "https://x.com/" + u.screen_name });
  });
  (Array.isArray(e.hashtags) ? e.hashtags : []).forEach((t) => {
    if (typeof t.text === "string" && Array.isArray(t.indices)) spans.push({ s: t.indices[0], e: t.indices[1], h: "https://x.com/hashtag/" + encodeURIComponent(t.text.slice(0, 100)) });
  });
  // (inside the shown range only: it leaves out leading @replies and the trailing media link)
  const shown = spans.filter((sp) => sp.s >= from && sp.e <= to).map((sp) => ({ s: sp.s - from, e: sp.e - from, h: sp.h, t: sp.t }));
  // (Twitter's text comes HTML-escaped: segments are unescaped to plain text)
  return segmentsOf(cps.slice(from, to), shown, (u) => unescapeTweet(u.join("")));
}
function tweetAuthor(u) {
  u = u || {};
  const handle = /^\w{1,15}$/.test(u.screen_name || "") ? u.screen_name : "";
  return { name: str(u.name, 100), handle, avatar: mediaUrl(u.profile_image_url_https, "twitter"), url: handle ? "https://x.com/" + handle : null };
}
function tweetMedia(tw) {
  const out = {};
  const list = Array.isArray(tw.mediaDetails) ? tw.mediaDetails.slice(0, 4) : [];
  const photos = list.filter((m) => m && m.type === "photo").map((m) => {
    const base = mediaUrl(m.media_url_https, "twitter");
    const info = m.original_info || {};
    return base && { src: base + "?name=small", full: base + "?name=large", alt: str(m.ext_alt_text, 1000), w: num(info.width), h: num(info.height) };
  }).filter(Boolean);
  if (photos.length) out.images = photos;
  const vid = list.find((m) => m && (m.type === "video" || m.type === "animated_gif"));
  if (vid && vid.video_info && Array.isArray(vid.video_info.variants)) {
    const mp4 = vid.video_info.variants
      .filter((v) => v && v.content_type === "video/mp4" && mediaUrl(v.url, "twitter"))
      .sort((a, b) => (a.bitrate || 0) - (b.bitrate || 0));
    // (the best one up to ~2.5 Mbit/s, else the smallest)
    const pick = mp4.filter((v) => (v.bitrate || 0) <= 2500000).pop() || mp4[0];
    const info = vid.original_info || {};
    if (pick) out.video = { src: mediaUrl(pick.url, "twitter"), poster: mediaUrl(vid.media_url_https, "twitter"), gif: vid.type === "animated_gif", w: num(info.width), h: num(info.height) };
  }
  // a link card (the link's title, description, picture)
  const c = tw.card, bv = c && c.binding_values;
  if (bv && !out.images && !out.video) {
    const val = (k) => (bv[k] && bv[k].string_value) || "";
    const img = bv.thumbnail_image_large || bv.summary_photo_image_large || bv.thumbnail_image || bv.summary_photo_image;
    const ent = ((tw.entities && tw.entities.urls) || []).find((u) => u.url === c.url);
    const url = linkUrl(ent ? ent.expanded_url : val("card_url"));
    if (url && val("title")) out.card = { url, title: str(val("title"), 300), description: str(val("description"), 500), thumb: mediaUrl(img && img.image_value && img.image_value.url, "twitter") };
  }
  return out;
}
function tweetPost(tw, quoted) {
  const author = tweetAuthor(tw.user);
  const id = /^\d{1,25}$/.test(tw.id_str || "") ? tw.id_str : "";
  const out = {
    author, segments: tweetSegments(tw), created: str(tw.created_at, 40),
    url: author.handle && id ? "https://x.com/" + author.handle + "/status/" + id : null,
    nsfw: tw.possibly_sensitive === true,
  };
  Object.assign(out, tweetMedia(tw));
  if (!quoted && tw.quoted_tweet && tw.quoted_tweet.__typename !== "TweetTombstone") out.quote = tweetPost(tw.quoted_tweet, true);
  return out;
}
async function fetchTweet(href) {
  const m = TWEET_RE.exec(href);
  if (!m) throw new Error("not a tweet");
  try {
    const tw = await getJson("https://cdn.syndication.twimg.com/tweet-result?lang=en&id=" + m[1] + "&token=" + tweetToken(m[1]));
    if (!tw || tw.__typename !== "Tweet" || typeof tw.text !== "string") throw new Error("tweet unavailable");
    return Object.assign({ kind: "post", platform: "twitter" }, tweetPost(tw, false), {
      counts: { replies: num(tw.conversation_count), likes: num(tw.favorite_count) },
    });
  } catch (e) {
    // the oEmbed fallback: the text only
    const data = await getJson("https://publish.twitter.com/oembed?omit_script=true&url=" + encodeURIComponent(href));
    if (!data || typeof data.html !== "string") throw e;
    return { kind: "quote", author: str(data.author_name, 100), html: data.html.slice(0, 20000) };
  }
}

const PLATFORMS = {
  bluesky: {
    origins: ["https://public.api.bsky.app/*"],
    label: "Bluesky",
    match: (href) => BSKY_RE.test(href),
    fetch: fetchBluesky,
  },
  twitter: {
    origins: ["https://cdn.syndication.twimg.com/*", "https://publish.twitter.com/*"],
    label: "Twitter/X",
    match: (href) => TWEET_RE.test(href),
    fetch: fetchTweet,
  },
  giphy: {
    origins: ["https://giphy.com/*"],
    label: "Giphy",
    match: (href) => /^https?:\/\/(?:www\.)?giphy\.com\/gifs\/[\w-]+/i.test(href),
    // Giphy's oEmbed has no html field, just a direct media URL.
    fetch: async (href) => {
      const data = await getJson("https://giphy.com/services/oembed?url=" + encodeURIComponent(href));
      if (!data || typeof data.url !== "string") throw new Error("oEmbed response missing usable content");
      return {
        kind: "media",
        mediaType: data.type === "video" ? "video" : "img",
        url: data.url,
        width: Number.isFinite(data.width) ? data.width : null,
        height: Number.isFinite(data.height) ? data.height : null,
      };
    },
  },
};

async function fetchOembedData(platform, href) {
  const spec = PLATFORMS[platform];
  if (!spec) throw new Error("unknown platform: " + platform);
  if (typeof href !== "string" || !spec.match(href)) throw new Error("href does not match platform");
  const out = await spec.fetch(href);
  if (!out) throw new Error("no usable content");
  return out;
}

// Both Firefox and Chrome refuse permissions.request() unless it's a
// synchronous click on an extension-owned page — calling it here in response
// to a content-script message doesn't count. permission-prompt.html, a small
// popup with its own button, provides that click; once it closes, check the
// real permission state rather than trusting anything it reports (it may be
// closed without completing the request).
//
// Scoped per platform deliberately, even though it means two separate grant
// flows if the user wants both Bluesky and Twitter/X: a button labeled
// "Enable Bluesky previews" should only ever grant Bluesky, not silently
// bundle in Twitter/X too.
function requestViaPopup(platform) {
  const spec = PLATFORMS[platform];
  if (!spec) return Promise.resolve(false);
  const permSet = { origins: [spec.origins[0]] }; // (the one that says it's enabled)
  return new Promise((resolve) => {
    let winId = null;
    function finish() {
      api.windows.onRemoved.removeListener(onClosed);
      api.permissions.contains(permSet)
        .then((has) => resolve(!!has))
        .catch(() => resolve(false));
    }
    function onClosed(windowId) {
      if (windowId === winId) finish();
    }
    const url = api.runtime.getURL("permission-prompt.html") +
      "?" + spec.origins.map((o) => "origin=" + encodeURIComponent(o)).join("&") + "&label=" + encodeURIComponent(spec.label);
    api.windows
      .create({ url, type: "popup", width: 420, height: 260 })
      .then((win) => { winId = win.id; api.windows.onRemoved.addListener(onClosed); })
      .catch(() => resolve(false));
  });
}

// The record keys the content script may keep in storage.session (see "orr-session" below).
const SESSION_KEY_RE = /^(threadVisits|visitedPosts|subVisits|seenPosts|collapsedComments|commentSorts|recentSubs|over18|rl429|rl429site|stickyTimes|orrSubThemeIdx|orrSubTheme:[^\s]{1,100})$/;
if (api.runtime && api.runtime.onMessage) {
  api.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg) return;
    // The browser session's memory (storage.session: gone when the browser closes) for the
    // content script, which Firefox gives no storage.session: what rebuild.js writes down
    // while you're logged out (threads and posts opened, collapsed comments, recent subs,
    // comment sorts, subreddit looks, the over-18 answer, a rate-limit cooldown, stickies'
    // authors and post times). Those
    // record keys only.
    if (msg.type === "orr-session") {
      const area = api.storage && api.storage.session;
      const ok = (k) => typeof k === "string" && SESSION_KEY_RE.test(k);
      if (!area || !sender || sender.id !== api.runtime.id) { sendResponse({ items: {} }); return; }
      if (msg.op === "get") {
        let keys = [];
        if (Array.isArray(msg.keys)) keys = msg.keys.filter(ok);
        else if (msg.keys && typeof msg.keys === "object") {
          keys = {};
          Object.keys(msg.keys).filter(ok).forEach((k) => { keys[k] = msg.keys[k]; });
        }
        Promise.resolve(area.get(keys)).then((items) => sendResponse({ items: items || {} })).catch(() => sendResponse({ items: {} }));
        return true;
      }
      if (msg.op === "set" || msg.op === "remove") {
        const job = msg.op === "set"
          ? (() => { const items = {}; Object.keys(msg.items || {}).filter(ok).forEach((k) => { items[k] = msg.items[k]; }); return area.set(items); })()
          : area.remove((Array.isArray(msg.keys) ? msg.keys : []).filter(ok));
        Promise.resolve(job).then(() => sendResponse({ ok: true })).catch(() => sendResponse({ ok: false }));
        return true;
      }
      sendResponse({ items: {} });
      return;
    }
    if (msg.type === "orr-check-embed-permission") {
      const spec = PLATFORMS[msg.platform];
      if (!spec) { sendResponse({ granted: false }); return; }
      api.permissions.contains({ origins: [spec.origins[0]] })
        .then((has) => sendResponse({ granted: !!has }))
        .catch(() => sendResponse({ granted: false }));
      return true; // keep the message channel open for the async response
    }
    if (msg.type === "orr-request-embed-permission") {
      requestViaPopup(msg.platform).then((granted) => sendResponse({ granted: !!granted }));
      return true;
    }
    if (msg.type === "orr-fetch-oembed") {
      fetchOembedData(msg.platform, msg.href)
        .then((data) => sendResponse({ data }))
        .catch((e) => sendResponse({ error: String((e && e.message) || e) }));
      return true;
    }
    // Reachability check for a v.redd.it DASH manifest from the background — the
    // only context that is CORS-exempt (via v.redd.it host_permissions) and carries
    // the session. Reddit now 403s even this, so the content script uses the result
    // to decide whether to show the "Watch on Reddit" fallback. Host-locked to v.redd.it.
    if (msg.type === "orr-vreddit-fetch") {
      const u = String((msg && msg.url) || "");
      if (!/^https:\/\/v\.redd\.it\/[\w./?=&%~-]+$/i.test(u)) { sendResponse({ ok: false, error: "bad url" }); return; }
      fetch(u, { credentials: "include" })
        .then((r) => sendResponse({ ok: r.ok, status: r.status }))
        .catch((e) => sendResponse({ ok: false, error: String((e && e.message) || e) }));
      return true;
    }
  });
}
