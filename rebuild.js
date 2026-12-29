"use strict";

// EXPERIMENTAL "rebuild" mode: on a subreddit / front-page LISTING route, throw
// away new Reddit's DOM and render OLD Reddit's real frontend from the JSON API,
// styled by the bundled archived stylesheet (vendor/oldreddit.bundled.css).
//
// Data path: same-origin `fetch(path + '/.json', {credentials:'include'})`, which
// rides the logged-in user's reddit_session cookie. Logged-out users get a 403
// network-security block instead; for them listings and threads are read from
// Reddit's server-rendered HTML (see "logged-out fallback" below). Anything else
// that fails falls back to letting new Reddit render, never leaving the page blank.
//
// Pure builders are exposed on globalThis.ORR_REBUILD for unit testing.

(function () {
  const api = typeof browser !== "undefined" ? browser : chrome;
  const ORR = globalThis.ORR;

  // ---------- pure helpers (testable) ----------------------------------

  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  // A stretch of time like old reddit says it ("5 hours"), from a number of seconds.
  function durationText(secs) {
    const s = Math.max(0, Math.floor(secs));
    const units = [
      ["year", 31536000],
      ["month", 2592000],
      ["day", 86400],
      ["hour", 3600],
      ["minute", 60],
      ["second", 1],
    ];
    for (const [name, len] of units) {
      if (s >= len || name === "second") {
        const n = Math.floor(s / len);
        return `${n} ${name}${n === 1 ? "" : "s"}`;
      }
    }
    return "0 seconds";
  }
  // Relative age like old reddit ("5 hours ago"), from a unix seconds timestamp.
  function formatAge(createdUtc, nowMs) {
    const now = nowMs == null ? Date.now() : nowMs;
    return durationText(now / 1000 - createdUtc) + " ago";
  }

  // The exact time, in the reader's own time zone, for a "N hours ago" tooltip — old
  // reddit's format: "Tue Oct 20 15:16:19 2026 EDT" (issue #32).
  const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  function exactTime(createdUtc) {
    const d = new Date((createdUtc || 0) * 1000);
    if (!createdUtc || isNaN(d.getTime())) return "";
    let tz = "";
    try {
      const part = new Intl.DateTimeFormat("en-US", { timeZoneName: "short" }).formatToParts(d).find((x) => x.type === "timeZoneName");
      tz = part ? part.value : "";
    } catch (e) { /* no Intl: no zone name */ }
    const p2 = (n) => String(n).padStart(2, "0");
    return `${DAY_NAMES[d.getDay()]} ${MONTH_NAMES[d.getMonth()]} ${d.getDate()} ${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())} ${d.getFullYear()}` + (tz ? " " + tz : "");
  }
  // A "N hours ago" <time> with the exact time on hover.
  function timeHtml(createdUtc, nowMs) {
    const iso = new Date((createdUtc || 0) * 1000).toISOString();
    return `<time datetime="${esc(iso)}" title="${esc(exactTime(createdUtc))}">${esc(formatAge(createdUtc, nowMs))}</time>`;
  }
  // Old reddit's "*" right after the time of a post or comment that was edited, "last edited
  // N ago" on hover (`edited`: unix seconds, or false/absent when it never was).
  function editedHtml(edited, nowMs) {
    if (!(typeof edited === "number" && edited > 0)) return "";
    return `<time class="edited-timestamp" title="last edited ${esc(formatAge(edited, nowMs))}" datetime="${esc(new Date(edited * 1000).toISOString())}">*</time>`;
  }
  // Old reddit's cake on a name on its cake day (the account's birthday).
  function cakeDayHtml(d) {
    return d && d.author_cakeday ? '<span class="userattrs"><span class="cakeday" title="today is their cake day">cake day</span></span>' : "";
  }

  function thumbnailHtml(d, permalink) {
    if (d.orr_no_thumb) return ""; // (post type unknown: no self/link icon to pick)
    const t = d.thumbnail;
    if (t && /^https?:\/\//.test(t) && !d.over_18) {
      // 70px wide with the height in proportion, like old reddit (a 140×93 preview → 70×46).
      // Size known from the JSON, or from the preview URL's own width/height; else the
      // image keeps its shape once loaded (no height attribute).
      let tw = d.thumbnail_width, th = d.thumbnail_height;
      if (!(tw > 0 && th > 0)) {
        tw = +((/[?&]width=(\d+)/.exec(t) || [])[1] || 0);
        th = +((/[?&]height=(\d+)/.exec(t) || [])[1] || 0);
      }
      // (at most 70 tall, like old reddit's thumbnails — a tall picture is cropped, see CSS)
      const hAttr = tw > 0 && th > 0 ? ` height="${Math.max(1, Math.min(70, Math.floor((70 * th) / tw)))}"` : "";
      const zoom = thumbZoomSrc(d);
      return `<a class="thumbnail may-blank" href="${esc(permalink)}"${zoom ? ` data-orr-zoom="${esc(zoom)}"` : ""}><img src="${esc(t)}" width="70"${hAttr} alt=""></a>`;
    }
    const cls = d.is_self ? "self" : d.over_18 ? "nsfw" : "default";
    return `<a class="thumbnail ${cls} may-blank" href="${esc(permalink)}"></a>`;
  }

  // A bigger picture for hovering a post's thumbnail (the hover zoom): a link post's preview,
  // a video's poster — posts whose own preview box has no picture to show. ~640px wide.
  function thumbZoomSrc(d) {
    if (d.orr_zoom && /^https:\/\//.test(d.orr_zoom)) return d.orr_zoom;
    const im = d.preview && d.preview.images && d.preview.images[0];
    if (!im) return "";
    const res = (im.resolutions || []).filter((r) => r && r.url && r.width);
    const pick = res.find((r) => r.width >= 640) || res[res.length - 1] || im.source;
    const u = pick && pick.url ? String(pick.url).replace(/&amp;/g, "&") : "";
    return /^https:\/\//.test(u) ? u : "";
  }

  // True for links that point at an image (reddit/imgur CDNs or a direct image URL),
  // e.g. https://preview.redd.it/xyz.png?width=573&...&s=abc
  function isImageUrl(href) {
    if (typeof href !== "string" || !href) return false;
    // Video files (incl. imgur .gifv) are handled by externalMediaExpando, not as images.
    if (/\.(gifv|mp4|webm|mov)(?:[?#]|$)/i.test(href)) return false;
    if (/(?:i\.redd\.it|preview\.redd\.it|external-preview\.redd\.it|i\.imgur\.com)\//i.test(href)) return true;
    return /\.(png|jpe?g|gif|webp)(?:[?#]|$)/i.test(href);
  }

  // Reddit serves a v.redd.it video as a video-only DASH mp4 plus a separate audio
  // file, described together by one DASH manifest. Derive that manifest's base URL
  // from the fallback (video) URL. Returns null if this isn't a v.redd.it fallback URL.
  function vRedditBase(fallbackUrl) {
    const m = /^(https?:\/\/v\.redd\.it\/[^/?#]+)\//i.exec(fallbackUrl || "");
    return m ? m[1] : null;
  }

  function embedHtml(src, extra, w, h, after) {
    // referrerpolicy: YouTube's embedded player requires a referrer/origin header
    // as of late 2025 and throws error 153 without one — "no-referrer" broke it.
    // strict-origin-when-cross-origin is the browser's own default when nothing is
    // specified at all: it reveals only the origin (https://www.reddit.com), never
    // the specific path/post, so it's not a meaningful privacy step down.
    return `<div class="expando-container"><iframe class="orr-embed" src="${esc(src)}" width="${w || 640}" height="${h || 360}" frameborder="0" loading="lazy" referrerpolicy="strict-origin-when-cross-origin" ${extra || ""}></iframe>${after || ""}</div>`;
  }

  // Bluesky/Twitter/Twitch-clip/Imgur embeds are blocked by Reddit's own page CSP
  // (frame-src) — see issue #20. Editing that CSP doesn't work (Firefox merges any
  // extension CSP edit with the original by design; Chrome's declarativeNetRequest
  // can only overwrite a header wholesale). Bluesky and Twitter have public post
  // data (Bluesky's API, Twitter's embed syndication; Giphy has oEmbed), so those
  // get fetched (via background.js, using a narrow optional host permission) and
  // rendered NATIVELY as same-origin DOM (see renderOembedNode/renderSocialPost —
  // never the provider's raw HTML) instead of a cross-origin iframe. Twitch clips have no such endpoint (RES doesn't solve
  // that one either) and Imgur's API needs a registered client ID, so both just
  // get a plain external link via externalLinkOnly.
  function oembedGatedEmbed(platform, originalUrl, label) {
    return `<div class="expando-container orr-embed-gate" data-embed-platform="${esc(platform)}" data-embed-href="${esc(originalUrl)}" data-embed-label="${esc(label)}">` +
      `<p>Reddit blocks ${esc(label)} previews from loading inline unless you allow it.</p>` +
      `<button type="button" class="orr-embed-allow">Enable ${esc(label)} previews</button>` +
      `<a href="${esc(originalUrl)}" target="_blank" rel="noopener noreferrer">open on ${esc(label)} instead &#8599;</a>` +
      `</div>`;
  }
  function externalLinkOnly(originalUrl, label) {
    return `<div class="expando-container orr-embed-gate">` +
      `<p>Reddit blocks ${esc(label)} previews from loading inline, and there's no way to show them without it.</p>` +
      `<a href="${esc(originalUrl)}" target="_blank" rel="noopener noreferrer">open on ${esc(label)} instead &#8599;</a>` +
      `</div>`;
  }
  // Expand common non-Reddit media hosts inline (RES "show images" style), from a
  // post's outbound URL. Returns { type, html } or null.
  function externalMediaExpando(url) {
    if (!url) return null;
    let m;
    if ((m = /(?:youtube\.com\/(?:watch\?(?:.*&)?v=|shorts\/|embed\/|live\/)|youtu\.be\/)([\w-]{11})/i.exec(url))) {
      const t = (/[?&](?:t|start)=(\d+)/.exec(url) || [])[1];
      return { type: "video", html: embedHtml("https://www.youtube-nocookie.com/embed/" + m[1] + (t ? "?start=" + t : ""), 'allow="accelerometer; autoplay; encrypted-media; gyroscope; picture-in-picture" allowfullscreen') };
    }
    if ((m = /redgifs\.com\/(?:watch|ifr)\/([A-Za-z0-9]+)/i.exec(url))) {
      return { type: "video", html: embedHtml("https://www.redgifs.com/ifr/" + m[1], "allowfullscreen") };
    }
    if ((m = /streamable\.com\/(?:e\/)?([A-Za-z0-9]+)/i.exec(url))) {
      return { type: "video", html: embedHtml("https://streamable.com/e/" + m[1], "allowfullscreen") };
    }
    if (/(?:twitter\.com|x\.com)\/[^/]+\/status\/\d+/i.test(url)) {
      return { type: "video", html: oembedGatedEmbed("twitter", url, "Twitter/X") };
    }
    if ((m = /(?:tiktok\.com\/@[^/]+\/video\/|tiktok\.com\/v\/|vm\.tiktok\.com\/)(\d+)/i.exec(url))) {
      // TikTok's servers sometimes send its player junk instead of the video ("Player error"),
      // so the video's own page is linked under the frame. The address is made from the ID (and
      // the name, when the link has one; TikTok finds the video without it): it's always TikTok's.
      const by = (/tiktok\.com\/(@[\w.-]+)\/video\//i.exec(url) || [])[1] || "@";
      return { type: "video", html: embedHtml("https://www.tiktok.com/embed/v2/" + m[1], "allowfullscreen", 340, 560,
        `<a class="orr-embed-open" href="https://www.tiktok.com/${esc(by)}/video/${m[1]}" target="_blank" rel="noopener noreferrer">open on TikTok &#8599;</a>`) };
    }
    if (/clips\.twitch\.tv\/[A-Za-z0-9-]+/i.test(url) || /twitch\.tv\/[^/]+\/clip\/[A-Za-z0-9-]+/i.test(url)) {
      return { type: "video", html: externalLinkOnly(url, "Twitch clip") };
    }
    if (/bsky\.app\/profile\/[^/]+\/post\/[A-Za-z0-9]+/i.test(url)) {
      return { type: "video", html: oembedGatedEmbed("bluesky", url, "Bluesky") };
    }
    if (/imgur\.com\/(?:a|gallery)\/[A-Za-z0-9]+/i.test(url)) {
      return { type: "image", html: externalLinkOnly(url, "Imgur") };
    }
    if (/^https?:\/\/(?:www\.)?giphy\.com\/gifs\/[\w-]+/i.test(url)) {
      return { type: "image", html: oembedGatedEmbed("giphy", url, "Giphy") };
    }
    // (https only: an http:// frame on Reddit's https page is blocked as mixed content —
    // it would only ever be an empty box. Some sites refuse to be framed at all, so the
    // PDF's own link sits under the frame.)
    if (/^https:\/\//i.test(url) && /\.pdf(\?|#|$)/i.test(url)) {
      return { type: "selftext", pdf: true, html: `<div class="expando-container"><iframe class="orr-embed orr-pdf" src="${esc(url)}" loading="lazy" referrerpolicy="no-referrer"></iframe>` +
        `<a class="orr-pdf-open" href="${esc(url)}" target="_blank" rel="noopener noreferrer">open the PDF &#8599;</a></div>` };
    }
    if (/\.(mp3|ogg|oga|wav|m4a|flac|opus)(\?|#|$)/i.test(url)) {
      return { type: "video", html: `<div class="expando-container"><audio class="orr-directaudio" controls preload="metadata" src="${esc(url)}"></audio></div>` };
    }
    if (/\.gifv(\?|$)/i.test(url)) {
      return { type: "video", html: `<div class="expando-container"><video class="orr-directvideo" controls loop preload="metadata" width="640"><source src="${esc(url.replace(/\.gifv(\?|$)/i, ".mp4$1"))}" type="video/mp4"></video></div>` };
    }
    if (/\.(mp4|webm|mov)(\?|$)/i.test(url)) {
      return { type: "video", html: `<div class="expando-container"><video class="orr-directvideo" controls preload="metadata" width="640"><source src="${esc(url)}"></video></div>` };
    }
    return null;
  }

  // Old reddit's self-text box: .usertext > .usertext-body > .md (".link .usertext .md"
  // gives it its padding). Reddit's own selftext_html — and ours — already comes
  // wrapped in a .md div, so don't nest a second one.
  function selfTextBox(html, extraClass, after) {
    const md = after && !html ? "" : /^\s*(?:<!--[\s\S]*?-->\s*)*<div class="md">/.test(html) ? html : `<div class="md">${html}</div>`;
    return `<div class="expando-container${extraClass ? " " + extraClass : ""}"><div class="usertext"><div class="usertext-body">${md}${after || ""}</div></div></div>`;
  }

  // A poll (poll_data): its choices — with each one's votes and share where Reddit sends them
  // (once voting has closed, or to someone who voted) — the total, and when voting closes.
  // Voting itself happens on Reddit: the link opens the post there.
  function pollHtml(d) {
    const p = d && d.poll_data;
    if (!p || !Array.isArray(p.options) || !p.options.length) return "";
    const counts = p.options.every((o) => typeof o.vote_count === "number");
    const total = typeof p.total_vote_count === "number" ? p.total_vote_count
      : counts ? p.options.reduce((n, o) => n + o.vote_count, 0) : null;
    const lis = p.options.map((o) => {
      const mine = p.user_selection != null && String(p.user_selection) === String(o.id);
      const share = counts && total ? (o.vote_count / total) * 100 : 0;
      return `<li class="orr-poll-option${mine ? " orr-poll-mine" : ""}">` +
        (counts ? `<span class="orr-poll-bar" style="width:${share.toFixed(1)}%"></span>` : "") +
        `<span class="orr-poll-text">${esc(o.text)}</span>` +
        (mine ? ' <span class="orr-poll-you">your vote</span>' : "") +
        (counts ? ` <span class="orr-poll-count">${esc(o.vote_count.toLocaleString("en-US"))} (${Math.round(share)}%)</span>` : "") +
        `</li>`;
    }).join("");
    const now = Date.now();
    const end = +p.voting_end_timestamp || 0;
    const open = !p.orr_closed && (!end || end > now);
    const href = String(d.permalink || "").replace(/\/+$/, "") + "/#orr-native";
    const bits = [
      total != null ? `${esc(total.toLocaleString("en-US"))} vote${total === 1 ? "" : "s"}` : "",
      !end ? (open ? "" : "voting closed") : open ? `voting closes in ${durationText((end - now) / 1000)}` : `voting closed ${durationText((now - end) / 1000)} ago`,
      open && p.user_selection == null ? `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer">vote on Reddit &#8599;</a>` : "",
    ].filter(Boolean);
    return `<div class="orr-poll"><div class="orr-poll-title">poll</div><ul class="orr-poll-options">${lis}</ul>` +
      `<div class="orr-poll-meta">${bits.join(' <span class="separator">&middot;</span> ')}</div></div>`;
  }

  // A gallery picture's caption and the link its poster can attach to it (gallery_data
  // item: caption, outbound_url; logged out, parsed from <gallery-caption> into the same
  // fields). Only http(s) links; shown as their site, e.g. "example.com".
  function galleryCaption(it) {
    const caption = it && typeof it.caption === "string" ? it.caption.trim().slice(0, 500) : "";
    const raw = it && typeof it.outbound_url === "string" ? it.outbound_url.trim() : "";
    let link = "", site = "";
    try {
      const u = new URL(raw);
      if (u.protocol === "https:" || u.protocol === "http:") { link = u.href; site = u.host.replace(/^www\./, ""); }
    } catch (e) { /* no link */ }
    return { caption, link, site };
  }
  function galleryCaptionHtml(c) {
    const link = c.link ? `<a class="orr-gcaption-link" href="${esc(c.link)}" target="_blank" rel="noopener noreferrer nofollow ugc">${esc(c.site || c.link)}</a>` : "";
    return (c.caption ? `<span class="orr-gcaption-text">${esc(c.caption)}</span>` : "") + (c.caption && link ? " " : "") + link;
  }

  // An interactive app post (Devvit) from Reddit's JSON (logged in): the JSON carries none of
  // the app, only its text fallback with Reddit's notice under it — "This post contains content
  // not supported on old Reddit. Click here to view the full post" — which is all the preview
  // showed (2026-12-12, r/AlignmentChartFills' charts). The post's own page carries the app's
  // element, so it's fetched when the preview opens (orr_lazy_expando: fillLazyExpando), and
  // the app starts there as it does logged out (postFromShreddit → postExpandoContent).
  const APP_NOTICE_RE = /This post contains content not supported on old Reddit\./;
  function markJsonApp(d) {
    if (!d || d.orr_app || d.orr_lazy_expando || !d.is_self) return;
    if (!APP_NOTICE_RE.test(String(d.selftext_html || "") + String(d.selftext || ""))) return;
    d.orr_app = true;
    d.orr_lazy_expando = "selftext";
  }

  // Determine a post's expandable inline content, or null. Returns { type, html }
  // where type feeds the old-reddit expando-button sprite (selftext/image/video…).
  function postExpando(d) {
    // old-reddit HTML: the preview is fetched when it opens (see fillLazyExpando)
    if (d.orr_lazy_expando) return { type: d.orr_lazy_expando, html: "" };
    const ex = postExpandoContent(d);
    // A post can carry its own body text AND media — new Reddit allows text on an
    // image, gallery, video or link post, and the text is often what the comments
    // reply to. Show it under the media rather than dropping it (it used to vanish
    // whenever a post had media).
    if (ex && !ex.hasText && !d.is_self && !d.orr_app && d.selftext_html) {
      return {
        type: ex.type,
        hasText: true,
        html: ex.html + selfTextBox(d.selftext_html, "orr-post-text"),
      };
    }
    return ex;
  }

  // The post's inline content: its media, or (when it has none) its text.
  function postExpandoContent(d) {
    if (d.orr_app) {
      // An interactive Devvit app post (game, poll, map, live thread…). Its code is Reddit's,
      // and Reddit's scripts keep running under the rebuilt page: where the post brought the
      // app's own element (a thread page does), the runtime puts it back here (mountApps) and
      // Reddit's code starts the app in it. The note — open it on Reddit itself — is what
      // shows otherwise, or if the app doesn't start.
      const href = String(d.permalink || "").replace(/\/+$/, "") + "/#orr-native";
      const app = d.orr_app_surface;
      const note = selfTextBox(`<p>${app && app.init ? "This interactive Reddit app didn't start here." : "This post is an interactive Reddit app."} ` +
        `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer">Open it on Reddit &#8599;</a></p>`, "orr-app-note");
      if (app && app.init) {
        return {
          type: "selftext",
          html: `<div class="expando-container orr-app" data-orr-app-init="${esc(app.init)}" data-orr-app-style="${esc(app.style || "")}"` +
            (app.loader ? ` data-orr-app-loader="${esc(app.loader.name)}" data-orr-app-loader-src="${esc(app.loader.src)}" data-orr-app-loader-prefix="${esc(app.loader.prefix)}"` : "") +
            `></div>` + note.replace('class="expando-container orr-app-note"', 'class="expando-container orr-app-note" hidden'),
        };
      }
      return { type: "selftext", html: note };
    }
    if (d.is_self) {
      const poll = pollHtml(d);
      if (poll) return { type: "selftext", html: selfTextBox(d.selftext_html || "", "", poll) };
      return d.selftext_html
        ? { type: "selftext", html: selfTextBox(d.selftext_html) }
        : null;
    }
    // A crosspost carries its media (reddit_video / gallery / preview) on the
    // ORIGINAL post in crosspost_parent_list, not on d itself — fall back to it so
    // crossposted v.redd.it videos, galleries and images still render (they showed
    // nothing before, since d.media/d.gallery_data were empty on the crosspost).
    const xp = (d.crosspost_parent_list && d.crosspost_parent_list[0]) || null;
    const posterOf = (m) => {
      const s = m && m.preview && m.preview.images && m.preview.images[0] && m.preview.images[0].source;
      return s && s.url ? s.url : null;
    };
    const rv = (d.media && d.media.reddit_video) || (xp && xp.media && xp.media.reddit_video) || null;
    if (rv && rv.fallback_url) {
      // Reddit's fallback_url is a VIDEO-ONLY stream — the audio is a separate
      // v.redd.it file, described together by one DASH manifest. We attach that
      // manifest URL so the runtime can hand it to dash.js, which demuxes both
      // tracks into this same <video> element via Media Source Extensions (see
      // wireRedditVideo) — real sync, not a hand-rolled two-element approximation.
      // Reddit "gif" videos (is_gif) have no audio track — don't bother.
      const base = (rv.has_audio === false || rv.is_gif === true) ? null : vRedditBase(rv.fallback_url);
      const dashUrl = base ? base + "/DASHPlaylist.mpd" : "";
      const audioAttr = dashUrl ? ` data-dash-url="${esc(dashUrl)}"` : "";
      // Show Reddit's own preview thumbnail as a poster so the player shows a frame
      // instead of a black box before play (the <video> is preload="none").
      const pu = posterOf(d) || posterOf(xp);
      const poster = pu ? ` poster="${esc(pu)}"` : "";
      const softSrc = rv.orr_soft_url ? ` data-orr-soft-src="${esc(rv.orr_soft_url)}"` : ""; // (see useSoftVideo)
      return {
        type: dashUrl || rv.orr_muxed ? "video" : "video-muted",
        // (a Reddit "gif" is a silent MP4 — loop it like the GIF it stands for)
        html: `<div class="expando-container"><video class="reddit-video" controls preload="none"${rv.is_gif ? " loop muted playsinline data-orr-gif" : ""}${poster}${audioAttr}${softSrc} width="${esc(rv.width || 640)}" height="${esc(rv.height || 360)}"><source src="${esc(rv.fallback_url)}" type="video/mp4"></video></div>`,
      };
    }
    const gal = (d.is_gallery && d.gallery_data && d.media_metadata) ? d
      : (xp && xp.is_gallery && xp.gallery_data && xp.media_metadata ? xp : null);
    if (gal) {
      // Reddit's gallery metadata gives each item's real pixel size (x/y, not
      // width/height — a gallery-specific API quirk). Carry it alongside the
      // src through the same map+filter pass so indices can't drift apart,
      // and set it as plain width/height attributes so the browser reserves
      // the right aspect ratio before the image loads, instead of collapsing
      // to zero height and reflowing everything below it once it does — the
      // exact kind of shift that makes a page seem to "jump" while scrolling.
      const items = (gal.gallery_data.items || [])
        .map((it) => {
          const m = gal.media_metadata[it.media_id];
          const src = m && m.s ? m.s.u || m.s.gif : null;
          return src ? { src, w: m.s.x, h: m.s.y, ...galleryCaption(it) } : null;
        })
        .filter(Boolean);
      if (items.length) {
        const n = items.length;
        // Each picture's caption (and its link, if it has one), like old reddit's gallery: the
        // current one's shows under it (galleryCaptionHtml, then paintGalleryCaption as you page).
        const imgs = items.map((it, i) => {
          const wh = it.w && it.h ? ` width="${esc(it.w)}" height="${esc(it.h)}"` : "";
          const cap = it.caption ? ` alt="${esc(it.caption)}" data-caption="${esc(it.caption)}"` : "";
          const link = it.link ? ` data-caption-link="${esc(it.link)}"` : "";
          return `<img class="orr-gimg${i === 0 ? " active" : ""}"${wh}${cap}${link} src="${esc(it.src)}">`;
        }).join("");
        const nav =
          n > 1
            ? `<div class="orr-gnav-bar"><a class="orr-gnav" data-d="-1" href="javascript:void(0)">&lsaquo; prev</a> <span class="orr-gcount">1 / ${n}</span> <a class="orr-gnav" data-d="1" href="javascript:void(0)">next &rsaquo;</a></div>`
            : "";
        const caption = items.some((it) => it.caption || it.link)
          ? `<div class="orr-gcaption" aria-live="polite">${galleryCaptionHtml(items[0])}</div>` : "";
        return {
          type: "image gallery",
          html: `<div class="expando-container"><div class="orr-gallery" data-idx="0" data-n="${n}">${nav}<div class="orr-gitems">${imgs}</div>${caption}</div></div>`,
        };
      }
    }
    const ext = externalMediaExpando(d.url);
    if (ext) return ext;
    const isImg = d.post_hint === "image" || (xp && xp.post_hint === "image") || /\.(jpe?g|png|gif|webp)(\?|$)/i.test(d.url || "");
    if (isImg) {
      const source = (d.preview && d.preview.images && d.preview.images[0] && d.preview.images[0].source)
        || (xp && xp.preview && xp.preview.images && xp.preview.images[0] && xp.preview.images[0].source);
      const src = source && source.url ? source.url : d.url;
      // Reserve the real aspect ratio up front (see the gallery case above for
      // why) — only meaningful when source.url is what's actually used, since
      // a fallback to d.url has no matching dimensions.
      const wh = source && source.url && source.width && source.height
        ? ` width="${esc(source.width)}" height="${esc(source.height)}"` : "";
      return { type: "image", html: `<div class="expando-container"><span class="orr-resizable"><img class="preview"${wh} src="${esc(src)}"></span></div>` };
    }
    // No media: show body text — a link post's own (new Reddit allows both), or a
    // crossposted text post's original.
    const text = d.selftext_html || (xp && xp.selftext_html);
    if (text) return { type: "selftext", hasText: true, html: selfTextBox(text) };
    return null;
  }

  // Build one old-reddit listing item (.thing.link) from a post's `data` object.
  // Coarse post type for the post-type filter (image / video / text / link).
  function postType(d) {
    if (d.is_self) return "text";
    const xp = (d.crosspost_parent_list && d.crosspost_parent_list[0]) || null;
    if (d.is_video || (d.media && d.media.reddit_video) || (xp && (xp.is_video || (xp.media && xp.media.reddit_video))) ||
        d.post_hint === "hosted:video" || d.post_hint === "rich:video") return "video";
    if (d.is_gallery || (xp && xp.is_gallery) || d.post_hint === "image" || (xp && xp.post_hint === "image") || isImageUrl(d.url || "")) return "image";
    return "link";
  }

  // Only let Reddit's flair colours through as a hex value or a CSS named colour,
  // so a flair's background/text colour can't inject anything into the style attr.
  function safeFlairColor(c) {
    if (typeof c !== "string") return "";
    const s = c.trim();
    return /^#[0-9a-f]{3,8}$/i.test(s) || /^[a-z]+$/i.test(s) ? s : "";
  }
  // A flair's css class (author_flair_css_class / link_flair_css_class) as old reddit's classes —
  // "flair-<class>", "linkflair-<class>" — that a subreddit's own stylesheet styles (team logos,
  // image flairs). Only plain class names get through.
  function flairCssClasses(prefix, css) {
    return String(css || "").split(/\s+/).filter((c) => /^[A-Za-z0-9_-]{1,64}$/.test(c)).map((c) => ` ${prefix}-${c}`).join("");
  }

  // Render a Reddit flair (link or author) the way old reddit did: its richtext
  // parts — text plus emoji images — carrying the flair's own background/text
  // colours. Falls back to the plain *_flair_text. "" when there's nothing to show.
  function flairSpan(cls, text, richtext, bgColor, textColor) {
    let inner = "", hasContent = false;
    if (Array.isArray(richtext) && richtext.length) {
      inner = richtext.map((x) => {
        if (x && x.e === "emoji" && typeof x.u === "string" && /^https:\/\//i.test(x.u)) {
          hasContent = true;
          return `<img class="orr-flair-emoji" src="${esc(x.u)}" alt="${esc(x.a || "")}" title="${esc(x.a || "")}">`;
        }
        const t = (x && x.t) || "";
        if (t.trim()) hasContent = true;
        return esc(t);
      }).join("");
    } else if (text) {
      inner = esc(text);
      hasContent = true;
    }
    // (an image flair a subreddit's stylesheet draws from its css class can have no text at all)
    if (!hasContent) return / flair-/.test(cls) ? ` <span class="${cls}"></span>` : "";
    const bg = safeFlairColor(bgColor);
    const style = bg ? ` style="background:${bg};border-color:${bg};color:${textColor === "light" ? "#fff" : "#000"}"` : "";
    const title = text || (Array.isArray(richtext) ? richtext.map((x) => (x && (x.e === "emoji" ? x.a : x.t)) || "").join("") : "");
    return ` <span class="${cls}"${style} title="${esc(title)}">${inner}</span>`;
  }

  // A deleted account renders as plain "[deleted]" (no /user/ link), like old reddit.
  // distinguished: a comment or post its author marked as a moderator's or an admin's. Old reddit
  // shows that name in green with [M] after it (an admin's in red, with [A]).
  function authorHtml(a, distinguished, sub) {
    if (a === "[deleted]") return "<span>[deleted]</span>";
    const dk = distinguished === "moderator" || distinguished === "admin" ? distinguished : "";
    if (!dk) return `<a href="/user/${esc(a)}" class="author may-blank">${esc(a)}</a>`;
    const title = dk === "admin" ? "reddit admin, speaking officially" : sub ? `moderator of /r/${sub}, speaking officially` : "moderator, speaking officially";
    const mark = dk === "moderator" && sub ? `<a class="moderator" title="${esc(title)}" href="/r/${esc(sub)}/about/moderators">M</a>`
      : `<span class="${dk}" title="${esc(title)}">${dk === "admin" ? "A" : "M"}</span>`;
    return `<a href="/user/${esc(a)}" class="author ${dk} may-blank" title="${esc(title)}">${esc(a)}</a><span class="userattrs"> [${mark}]</span>`;
  }

  // ---------- your account in the markup (testable) ---------------------
  // Logged in, the JSON carries your vote (`likes`: true / false / null), whether
  // you saved or hid a post, and whether it's archived or locked. Old reddit shows
  // a vote as likes / dislikes / unvoted classes on the midcol, entry and score,
  // and upmod / downmod arrows.
  function voteState(d) {
    return d && d.likes === true ? "likes" : d && d.likes === false ? "dislikes" : "unvoted";
  }
  function accountDataAttrs(d) {
    return (d.saved ? ' data-saved="true"' : "") + (d.hidden ? ' data-hidden="true"' : "") +
      (d.archived ? ' data-archived="true"' : "") + (d.locked ? ' data-locked="true"' : "");
  }
  // Why you can't comment in a subreddit, from its about.json (logged in) — or null.
  function commentBlock(about) {
    const d = (about && about.data) || about || {};
    const sub = d.display_name || "";
    if (d.user_is_banned) return { code: "banned", text: `you're banned from r/${sub}, so you can't comment there.` };
    if (d.restrict_commenting && !d.user_is_contributor && !d.user_is_moderator)
      return { code: "restricted", text: `only approved users can comment in r/${sub}.` };
    return null;
  }
  // The vote arrows (and, for posts, the score between them). Clickable for
  // everyone, like old reddit's: logged out they nudge you to log in.
  function midcolHtml(d, scoreHtml) {
    const vs = voteState(d);
    return (
      `<div class="midcol ${vs}">` +
      `<div class="arrow ${vs === "likes" ? "upmod" : "up"}" role="button" tabindex="0" aria-label="upvote" aria-pressed="${vs === "likes"}"></div>` +
      (scoreHtml || "") +
      `<div class="arrow ${vs === "dislikes" ? "downmod" : "down"}" role="button" tabindex="0" aria-label="downvote" aria-pressed="${vs === "dislikes"}"></div>` +
      `</div>`
    );
  }
  // The buttons that act on your account, after a thing's own ones: save, hide (posts),
  // edit / delete (your own), report (others'), reply (comments). They're rendered for
  // everyone but CSS shows them only when you're logged in (html.orr-logged-in) and
  // edit / delete only on your own things (.orr-mine) — the first render can come
  // before /api/me.json answers. kind: "link" | "comment". A post's save / hide / report
  // show logged out too, as on old reddit (clicking one asks you to log in): they're plain
  // buttons (orr-lo-link, not orr-li-only), so a subreddit's style lays them out like the rest.
  function actionButtonsHtml(d, kind) {
    const a = (cls, label) => `<a href="javascript:void(0)" class="${cls}" role="button">${label}</a>`;
    const lo = kind === "link" ? "orr-lo-link" : "orr-li-only";
    let h = `<li class="${lo} orr-save-li">${a("orr-save", d.saved ? "unsave" : "save")}</li>`;
    if (kind === "link") h += `<li class="${lo} orr-hide-li">${a("orr-hide", d.hidden ? "unhide" : "hide")}</li>`;
    if (kind !== "link" || d.is_self) h += `<li class="orr-own-only">${a("orr-edit", "edit")}</li>`;
    h += `<li class="orr-own-only">${a("orr-delete", "delete")}</li>`;
    h += `<li class="${lo} orr-not-own">${a("orr-report", "report")}</li>`;
    if (kind === "comment" && !d.locked && !d.archived) h += `<li class="orr-li-only orr-reply-li">${a("orr-reply", "reply")}</li>`;
    return h;
  }

  // a Reddit video's own address (v.redd.it/<id>), not one of its files
  function isVideoPageUrl(u) { return /^https?:\/\/v\.redd\.it\/[A-Za-z0-9]+\/?(?:[?#]|$)/i.test(String(u || "")); }

  function buildItem(d, opts) {
    opts = opts || {};
    const permalink = d.permalink || "/comments/" + (d.id || "");
    // (a Reddit video's own address, v.redd.it/<id>, used to lead to its post — that's where
    // old reddit's title went — and now leads to a page Reddit refuses logged out: openVideoPost)
    const linkHref = d.is_self || isVideoPageUrl(d.url) ? permalink : d.url || permalink;
    const scoreHidden = d.score_hidden || d.hide_score;
    const score = scoreHidden ? "&bull;" : esc(scoreText(d.score));
    const comments = d.num_comments === 1 ? "1 comment" : `${esc(d.num_comments || 0)} comments`;
    const toSub = opts.showSub
      ? ` to <a href="/r/${esc(d.subreddit)}/" class="subreddit hover">r/${esc(d.subreddit)}</a>`
      : "";
    const oddeven = opts.odd ? "odd" : "even";
    const nsfw = d.over_18 ? "over18" : "";
    markJsonApp(d);
    // Expandable content. On a comments page (expandText) it's shown expanded;
    // in listings (expandoButton) it's collapsed behind an old-reddit expando box.
    const exp = opts.expandText || opts.expandoButton ? postExpando(d) : null;
    const expBtn =
      opts.expandoButton && exp
        ? `<div class="expando-button collapsed ${exp.type}" role="button" tabindex="0" aria-expanded="false" aria-label="expand"></div>`
        : "";
    // NSFW always blurs; a spoiler blurs only in listings — on a comments page you
    // deliberately opened the post, so show it (issue #7: spoilers in one click).
    const blur = d.over_18 ? " orr-nsfw" : d.spoiler && !opts.expandText ? " orr-spoiler" : "";
    const expando = exp ? `<div class="expando${blur}"${opts.expandoButton ? ' style="display:none"' : ""}>${exp.html}</div>` : "";
    const flairText = d.link_flair_text || (Array.isArray(d.link_flair_richtext) ? d.link_flair_richtext.map((x) => x.t || "").join("") : "");
    const linkFlairCss = flairCssClasses("linkflair", d.link_flair_css_class);
    const flairHtml = flairSpan("linkflairlabel orr-linkflair", d.link_flair_text, d.link_flair_richtext, d.link_flair_background_color, d.link_flair_text_color);
    const spoilerTag = d.spoiler ? ` <span class="linkflairlabel" style="background:#000;color:#fff">spoiler</span>` : "";
    const nsfwTag = d.over_18 ? ` <span class="linkflairlabel" style="background:#c00;color:#fff">NSFW</span>` : "";
    const vs = voteState(d);

    return (
      `<div class="thing id-${esc(d.name)} ${oddeven} ${nsfw}${d.stickied ? " stickied" : ""}${linkFlairCss ? " linkflair" + linkFlairCss : ""} link" id="thing_${esc(d.name)}"` +
      ` data-fullname="${esc(d.name)}" data-permalink="${esc(permalink)}" data-subreddit="${esc(d.subreddit)}"` +
      ` data-author="${esc(d.author)}" data-domain="${esc(d.domain)}" data-nsfw="${d.over_18 ? "true" : "false"}"` +
      ` data-flair="${esc(flairText)}" data-score="${esc(typeof d.score === "number" ? d.score : "")}" data-created="${esc(d.created_utc || 0)}"` +
      ` data-promoted="${d.promoted || d.is_created_from_ads_ui ? "true" : "false"}"` +
      ` data-comments="${esc(d.num_comments || 0)}"` +
      accountDataAttrs(d) +
      (d.orr_text_unsent && !d.selftext_html ? ' data-orr-textcheck="1"' : "") +
      (d.orr_lazy_expando ? ' data-orr-lazyexp="1"' : "") +
      ` data-ptype="${postType(d)}" data-crosspost="${d.crosspost_parent || (d.crosspost_parent_list && d.crosspost_parent_list.length) ? "true" : "false"}">` +
      `<span class="rank">${esc(opts.rank || "")}</span>` +
      midcolHtml(d, `<div class="score ${vs}" title="${esc(d.score)}">${score}</div>`) +
      thumbnailHtml(d, permalink) +
      `<div class="entry ${vs}">` +
      `<div class="top-matter">` +
      `<p class="title">` +
      `<a class="title may-blank" href="${esc(linkHref)}" tabindex="1">${esc(d.title)}</a>` +
      flairHtml + spoilerTag + nsfwTag +
      (d.domain ? ` <span class="domain">(<span>${esc(d.domain)}</span>)</span>` : "") + // (plain text: Reddit no longer has the /domain/… page old reddit linked it to)
      `</p>` +
      expBtn + // (old reddit's place: under the title, the tagline beside it)
      // (time/author can be unknown: a logged-out sticky comes from a highlight card that carries neither)
      `<p class="tagline">${d.is_original_content ? '<span class="oc-tag" title="original content">OC</span>' : ""}${d.created_utc || d.author ? "submitted" : ""}` +
      (d.created_utc ? " " + timeHtml(d.created_utc, opts.nowMs) + editedHtml(d.edited, opts.nowMs) : "") +
      (d.author ? ` by ${authorHtml(d.author, d.distinguished, d.subreddit)}${cakeDayHtml(d)}` : "") +
      flairSpan("flair" + flairCssClasses("flair", d.author_flair_css_class), d.author_flair_text, d.author_flair_richtext, d.author_flair_background_color, d.author_flair_text_color) +
      toSub +
      (d.stickied ? `${d.created_utc || d.author || toSub ? " - " : ""}<span class="stickied-tagline" title="selected by this subreddit's moderators">announcement</span>` : "") +
      (d.locked ? ` <span class="orr-locked" title="comments are locked">&#128274; locked</span>` : "") +
      `</p>` +
      `<ul class="flat-list buttons">` +
      `<li class="first"><a href="${esc(permalink)}" class="bylink comments may-blank">${comments}</a></li>` +
      `<li class="share"><a class="post-sharing-button" href="${esc(permalink)}">share</a></li>` +
      actionButtonsHtml(d, "link") +
      `</ul>` +
      `</div>` +
      expando +
      `</div><div class="clearleft"></div></div>`
    );
  }

  const TABS = [
    ["hot", ""],
    ["new", "new"],
    ["rising", "rising"],
    ["controversial", "controversial"],
    ["top", "top"],
  ];
  // Reddit only offers "best" for the front page, where it's the default (bare "/").
  const FRONT_TABS = [["best", ""], ["hot", "hot"]].concat(TABS.slice(1));
  const TAB_TITLES = {
    best: "New Reddit's default: popular posts with the most engagement",
    hot: "Old Reddit's classic default: posts getting lots of upvotes right now, favoring newer ones",
    new: "Newest posts first",
    rising: "New posts that are quickly gaining upvotes and comments",
    controversial: "Posts with a close split of upvotes and downvotes",
    top: "Most upvoted posts in the chosen time range",
  };

  function tabmenuHtml(route) {
    const base = route.homeBase != null ? route.homeBase : (route.scope === "front" ? "" : "/r/" + route.sub);
    let lis = (route.scope === "front" || route.bestTab ? FRONT_TABS : TABS).map(([name, seg]) => {
      const href = base + "/" + (seg ? seg + "/" : "");
      const sel = route.sort === name ? " selected" : "";
      return `<li class="${sel}"><a class="choice" href="${href}" title="${TAB_TITLES[name]}">${name}</a></li>`;
    }).join("");
    // a single subreddit's: "read", the threads you read there lately that have new comments (/r/<sub>/read/)
    if ((route.scope === "sub" || route.scope === "read") && route.sub && !route.combined && !/^(all|popular)$/i.test(route.sub))
      lis += `<li class="orr-read-tab${route.scope === "read" ? " selected" : ""}"><a class="choice" href="${esc(base)}/read/" ` +
        `title="Threads you read here lately that have new comments since">read</a></li>`;
    return `<ul class="tabmenu">${lis}</ul>`;
  }

  // ---------- the "read" page (the add-on's own) ----------
  // Threads you read in the last READ_DAYS days whose comment count has grown since: a
  // subreddit's ("read" beside its sort tabs, /r/<sub>/read/: opts.sub), or from every subreddit
  // (/read/, linked from a subreddit's). The rows arrive as each thread is checked (the runtime's
  // loadRead), so it starts out empty; how far that's got shows in a box fixed to the bottom of
  // the window, so it's in view wherever you've scrolled to.
  const READ_DAYS = 7;
  const THREAD_VISITS_CAP = 800; // read threads remembered (threadVisits; the oldest go first)
  function buildReadPage(opts) {
    opts = opts || {};
    const sub = opts.sub || "";
    const route = sub ? { scope: "read", sub, homeBase: "/r/" + sub } : { scope: "read" };
    // (beside the name or the tabs: how many threads are being checked, e.g. "175 threads read in the last 7 days")
    const count = `<span class="orr-read-count">${esc(opts.count || "")}</span>`;
    const inner =
      (sub ? buildHeader({ pageName: "r/" + sub, pageHref: "/r/" + sub + "/", me: opts.me, route, tabmenu: tabmenuHtml(route) + count })
        : buildHeader({ pageName: "read threads", pageHref: "/read/", me: opts.me, route, tabmenu: count })) +
      `<div class="side" role="complementary">${sideSearchHtml(sub ? { scope: "sub", sub } : { scope: "read" })}</div>` +
      `<a name="content"></a>` +
      `<div class="content" role="main">` +
      `<div id="siteTable" class="sitetable linklisting"></div>` +
      `<div class="orr-read-status" role="status" aria-live="polite">${esc(opts.status || "")}</div>` +
      `</div>`;
    return { className: "listing-page orr-read-page", inner };
  }
  // ---------- the "saved" page (the add-on's own, logged out) ----------
  // The threads you saved while logged out (savedPosts, kept until you unsave them), the latest
  // saved first, from what was noted when you saved them: no request is needed to list them.
  // Whether they have new comments is asked only when you say so (the box at the bottom, the same
  // as the "read" page's). opts.items: t3 data for buildItem.
  function buildSavedPage(opts) {
    opts = opts || {};
    const rows = (opts.items || []).map((d, i) => buildItem(d, { rank: i + 1, odd: i % 2 === 0, showSub: true })).join("");
    const inner =
      buildHeader({ pageName: "saved", pageHref: "/saved/", me: opts.me, route: { scope: "saved" },
        tabmenu: `<span class="orr-read-count">${esc(opts.count || "")}</span>` }) +
      `<div class="side" role="complementary">${sideSearchHtml({ scope: "saved" })}</div>` +
      `<a name="content"></a>` +
      `<div class="content" role="main">` +
      `<div id="siteTable" class="sitetable linklisting">${rows}</div>` +
      `<div class="orr-read-status" role="status" aria-live="polite">${esc(opts.status || "")}</div>` +
      `</div>`;
    return { className: "listing-page orr-read-page orr-saved-page", inner };
  }

  function navButtonsHtml(route, listing, count, t, extra) {
    const tq = (t ? "&t=" + t : "") + (extra || "");
    const parts = [];
    if (listing.before) {
      parts.push(
        `<a href="${route.basePath}/?count=${count}&before=${esc(listing.before)}${tq}" rel="prev nofollow">&lsaquo; prev</a>`
      );
    }
    if (listing.after) {
      parts.push(
        `<a href="${route.basePath}/?count=${count}&after=${esc(listing.after)}${tq}" rel="next nofollow">next &rsaquo;</a>`
      );
    }
    if (!parts.length) return "";
    return `<div class="nav-buttons"><span class="nextprev">view more: ${parts.join(" ")}</span></div>`;
  }

  // The old-reddit "links from:" time filter, shown on top/controversial listings.
  const TIMES = [
    ["hour", "past hour"],
    ["day", "past 24 hours"],
    ["week", "past week"],
    ["month", "past month"],
    ["year", "past year"],
    ["all", "all time"],
  ];

  // Reddit's `t` only has fixed buckets; for a custom "last N hours/days" window we
  // fetch the smallest bucket that fully contains it, then filter client-side to the
  // exact cutoff (see windowSince + the sinceUtc filter in buildBody). Hours fill the
  // big gap between Reddit's built-in "past hour" and "past 24 hours".
  function bucketForDays(days) {
    const d = parseInt(days, 10);
    if (!(d > 0)) return null;
    if (d <= 1) return "day";
    if (d <= 7) return "week";
    if (d <= 31) return "month";
    if (d <= 366) return "year";
    return "all";
  }
  function bucketForHours(hours) {
    const h = parseInt(hours, 10);
    if (!(h > 0)) return null;
    return h <= 24 ? "day" : bucketForDays(Math.ceil(h / 24));
  }
  function daysSince(days) {
    const d = parseInt(days, 10);
    return d > 0 ? Math.floor(Date.now() / 1000) - d * 86400 : null;
  }
  function hoursSince(hours) {
    const h = parseInt(hours, 10);
    return h > 0 ? Math.floor(Date.now() / 1000) - h * 3600 : null;
  }
  // Unified custom-window helpers (hours wins over days if both are present).
  // t=lastvisit: since your previous visit to the subreddit (params.lastVisit, unix s), rounded
  // up to whole hours, like "past N hours": within the hour, Reddit's own "past hour"; longer,
  // the smallest range covering it, cut off at N hours. (Not the exact time: a top listing
  // ranks a post from minutes ago far down, so cutting a range at minutes leaves little.)
  // A first visit (no lastVisit) is "past 24 hours", top's default.
  function lastVisitHours(params) {
    return Math.max(1, Math.ceil((Date.now() / 1000 - params.lastVisit) / 3600));
  }
  function windowBucket(params) {
    if (params.t === "lastvisit") {
      if (!params.lastVisit) return "day";
      const h = lastVisitHours(params);
      return h <= 1 ? "hour" : bucketForHours(h);
    }
    return params.hours ? bucketForHours(params.hours) : (params.days ? bucketForDays(params.days) : null);
  }
  function windowSince(params) {
    if (params.t === "lastvisit") {
      const h = params.lastVisit ? lastVisitHours(params) : 0;
      return h > 1 ? hoursSince(h) : null; // (within the hour: Reddit's "past hour" as it is)
    }
    return params.hours ? hoursSince(params.hours) : daysSince(params.days);
  }

  function timeMenuHtml(route, currentT, currentDays, currentHours, lastVisit, nowMs) {
    const customDays = parseInt(currentDays, 10);
    const customHours = parseInt(currentHours, 10);
    const custom = customDays > 0 || customHours > 0;
    const t = custom ? null : (currentT || "day"); // reddit's default for top/controversial
    const boldSel = ' style="font-weight:bold;text-decoration:underline"';
    let links = TIMES.map(([val, label]) => {
      const sel = val === t;
      return `<a href="${route.basePath}/?t=${val}"${sel ? boldSel : ""}>${label}</a>`;
    }).join(' <span class="separator">&middot;</span> ');
    // "since last visit": a subreddit's own listing only (see windowBucket)
    if (route.scope === "sub" && route.sub && !/^(all|popular)$/i.test(route.sub)) {
      links += ` <span class="separator">&middot;</span> <a href="${route.basePath}/?t=lastvisit"${t === "lastvisit" ? boldSel : ""}` +
        ` title="Posts submitted since your previous visit to this subreddit, rounded up to the next hour">since last visit${lastVisit ? " (" + esc(formatAge(lastVisit, nowMs)) + ")" : ""}</a>`;
    }
    // Custom "last N hours/days" windows — filtered client-side from the nearest bucket.
    // Hours fill the gap between Reddit's "past hour" and "past 24 hours".
    const customField =
      ` <span class="separator">&middot;</span> ` +
      `<span class="orr-custom-top"${customHours > 0 ? boldSel : ""}>last ` +
        `<input type="number" min="1" max="720" class="orr-hours-input" value="${customHours > 0 ? esc(String(customHours)) : ""}" ` +
          `placeholder="N" style="width:44px" aria-label="custom number of hours"> hours ` +
        `<a href="#" class="orr-hours-go">go</a></span>` +
      ` <span class="separator">&middot;</span> ` +
      `<span class="orr-custom-top"${customDays > 0 ? boldSel : ""}>last ` +
        `<input type="number" min="1" max="3650" class="orr-days-input" value="${customDays > 0 ? esc(String(customDays)) : ""}" ` +
          `placeholder="N" style="width:44px" aria-label="custom number of days"> days ` +
        `<a href="#" class="orr-days-go">go</a></span>`;
    return `<div class="menuarea" style="padding:5px 5px 5px 10px;font-size:small">links from: ${links}${customField}</div>`;
  }

  // Build the full old-reddit page body (className + innerHTML) for a listing.
  function buildBody(route, json, opts) {
    opts = opts || {};
    const listing = (json && json.data) || {};
    let children = (listing.children || []).filter((c) => c.kind === "t3");
    if (opts.sinceUtc) children = children.filter((c) => (c.data.created_utc || 0) >= opts.sinceUtc);
    // multireddits and combined (r/a+b+c) listings mix subs → show each post's sub
    const showSub = route.scope === "front" || route.scope === "multi" || route.combined || route.sub === "all" || route.sub === "popular";
    const startRank = (opts.startCount || 0) + 1;

    const items = children
      .map((c, i) =>
        buildItem(c.data, { rank: startRank + i, odd: i % 2 === 0, showSub, expandoButton: true, nowMs: opts.nowMs })
      )
      .join("");

    const count = (startRank - 1) + children.length;
    const homeBase = route.homeBase != null ? route.homeBase : "/r/" + route.sub;
    const pageName = route.scope === "front" ? "reddit.com" : route.scope === "multi" ? "m/" + route.sub : "r/" + route.sub;
    const headerLink = route.scope === "front" ? "/" : homeBase + "/";

    const inner =
      buildHeader({ tabmenu: tabmenuHtml(route), pageName, pageHref: headerLink, me: opts.me, route }) +
      `<div class="side" role="complementary">${sideSearchHtml(route)}</div>` +
      `<a name="content"></a>` +
      `<div class="content" role="main">` +
      (route.sort === "top" || route.sort === "controversial" ? timeMenuHtml(route, opts.t, opts.days, opts.hours, opts.lastVisit, opts.nowMs) : "") +
      `<div id="siteTable" class="sitetable linklisting">` +
      (items || `<p id="noresults" class="error">there doesn't seem to be anything here</p>`) +
      `</div>` +
      navButtonsHtml(route, listing, count, opts.t) +
      `</div>`;

    return { className: `listing-page ${route.sort}-page`, inner };
  }

  // A post's score as old reddit shows it in the vote column: 9999, 23.8k, 439k.
  function scoreText(n) {
    const v = Number(n);
    if (!isFinite(v)) return String(n == null ? "" : n);
    if (v >= 100000) return Math.floor(v / 1000) + "k";
    if (v >= 10000) return (v / 1000).toFixed(1) + "k";
    return String(v);
  }

  function formatNumber(n) {
    if (n == null || isNaN(n)) return "0";
    try {
      return Number(n).toLocaleString("en-US");
    } catch (e) {
      return String(n);
    }
  }

  // Render a wiki page (/r/{sub}/wiki/{page}) in old-reddit style. content_html is
  // Reddit's own sanitized HTML (raw_json=1).
  function buildWikiPage(route, json, opts) {
    opts = opts || {};
    const d = (json && json.data) || {};
    const contentHtml = d.content_html || (d.content_md ? "<pre>" + esc(d.content_md) + "</pre>" : "<p>(this wiki page is empty)</p>");
    // who changed it last and when (the JSON's revision_by / revision_date; logged out, the
    // "Last revised by" line under Reddit's own page: wikiFromHtml)
    const by = d.revision_by && d.revision_by.data && d.revision_by.data.name;
    const revised = by || d.revision_date
      ? `<div class="orr-wiki-revised">revision by ${by && /^[\w-]+$/.test(by) ? `<a class="author" href="/user/${esc(by)}/">${esc(by)}</a>` : "[unknown]"}` +
        `${d.revision_date ? " " + timeHtml(d.revision_date, opts.nowMs) : ""}</div>`
      : "";
    const sub = route.sub;
    const pageName = sub ? "r/" + sub : "reddit.com";
    const homeBase = sub ? "/r/" + sub : "";
    const headerRoute = { scope: sub ? "sub" : "front", sub, homeBase };
    const inner =
      buildHeader({
        tabmenu: `<ul class="tabmenu"><li class="selected"><a class="choice" href="${esc(route.basePath)}">wiki</a></li></ul>`,
        pageName, pageHref: homeBase + "/", me: opts.me, route: headerRoute,
      }) +
      `<div class="side" role="complementary">${sideSearchHtml(headerRoute)}</div>` +
      `<a name="content"></a><div class="content" role="main">` +
      `<div id="siteTable" class="sitetable"><div class="wiki-page-content"><h1 class="wiki-page-title">${esc(route.page.replace(/_/g, " "))}</h1>` +
      `<div class="usertext-body"><div class="md">${contentHtml}</div></div>${revised}</div></div></div>`;
    return { className: "wiki-page", inner };
  }

  // Build old reddit's right sidebar (.side) from /about.json + /about/rules.json.
  // description_html / rule description_html are Reddit's own sanitized markdown
  // HTML (fetched with raw_json=1) and are inserted as-is, like old reddit did.
  function buildSidebar(about, rules) {
    const d = (about && about.data) || {};
    const dn = d.display_name || "";
    const name = d.display_name_prefixed || (dn ? "r/" + dn : "");

    let html = '<div class="spacer"><div class="titlebox">';
    html += `<h1 class="redditname"><a class="hover" href="/r/${esc(dn)}/">${esc(name)}</a></h1>`;
    // old reddit's join / leave toggle (shown when logged in; the runtime POSTs /api/subscribe)
    const subbed = !!d.user_is_subscriber;
    if (d.name)
      html += `<span class="fancy-toggle-button subscribe-button toggle orr-li-only" data-sr="${esc(d.name)}" data-subscribers="${esc(d.subscribers || 0)}">` +
        `<a class="option add${subbed ? "" : " active"}" href="javascript:void(0)" role="button">join</a>` +
        `<a class="option remove${subbed ? " active" : ""}" href="javascript:void(0)" role="button">leave</a></span>`;
    html += `<div class="subscribers"><span class="number">${formatNumber(d.subscribers)}</span> <span class="word">readers</span></div>`;
    const online = d.active_user_count != null ? d.active_user_count : d.accounts_active;
    if (online != null)
      html += `<div class="users-online"><span class="number">${formatNumber(online)}</span> <span class="word">users here now</span></div>`;
    if (d.description_html) html += `<div class="usertext-body"><div class="md">${d.description_html}</div></div>`;
    else if (d.public_description)
      html += `<div class="usertext-body"><div class="md"><p>${esc(d.public_description)}</p></div></div>`;
    html += "</div></div>";

    const list = (rules && rules.rules) || [];
    if (list.length) {
      html += '<div class="spacer"><div class="sidecontentbox"><div class="title"><h1>Rules</h1></div>';
      html += '<div class="content"><ol class="rules-list" style="padding-left:0;list-style:none">';
      list.forEach((r, i) => {
        html += `<li class="rule" style="margin:0 0 8px 0"><b>${i + 1}. ${esc(r.short_name || "")}</b>`;
        if (r.description_html) html += `<div class="md">${r.description_html}</div>`;
        else if (r.description) html += `<div class="rule-desc">${esc(r.description)}</div>`;
        html += "</li>";
      });
      html += "</ol></div></div></div>";
    }
    return html;
  }

  // Old reddit's "over 18?" interstitial (its own markup + the bundled CSS's
  // .interstitial styles). The continue button is wired by showAgeGate.
  function buildAgeGate(opts) {
    opts = opts || {};
    const sub = opts.sub || "";
    const inner =
      buildHeader({ pageName: sub ? "r/" + sub : "reddit.com", pageHref: sub ? "/r/" + sub + "/" : "/", me: opts.me, route: { scope: sub ? "sub" : "front", sub } }) +
      `<div class="content" role="main"><div class="interstitial">` +
      `<img class="interstitial-image" src="https://www.redditstatic.com/interstitial-image-over18.png" alt="over 18" height="150" width="150">` +
      `<div class="interstitial-message md-container"><div class="md">` +
      `<h3>You must be 18+ to view this ${opts.what || (opts.post ? "post" : "community")}</h3>` +
      `<p>You must be at least eighteen years old to view this content. Are you over eighteen and willing to see adult content?</p>` +
      `</div></div>` +
      `<div class="buttons"><a href="/" class="c-btn c-btn-primary">no thank you</a>` +
      `<button type="button" class="c-btn c-btn-primary orr-over18-yes">continue</button></div>` +
      `</div></div>`;
    return { className: "over18", inner };
  }

  // Logged-out sidebar, from new Reddit's right-rail widgets (railFromHtml).
  // Section html is already allowlist-sanitized there. (From PR #28 by @dirkaw.)
  function buildRailSidebar(rail) {
    const dn = rail.name || "";
    let html = '<div class="spacer"><div class="titlebox">';
    html += `<h1 class="redditname"><a class="hover" href="/r/${esc(dn)}/">${esc(rail.prefixedName || "r/" + dn)}</a></h1>`;
    if (rail.weeklyVisitors != null)
      html += `<div class="subscribers"><span class="number">${formatNumber(rail.weeklyVisitors)}</span> <span class="word">weekly visitors</span></div>`;
    if (rail.weeklyContributions != null)
      html += `<div class="users-online"><span class="number">${formatNumber(rail.weeklyContributions)}</span> <span class="word">weekly contributions</span></div>`;
    if (rail.description) html += `<div class="usertext-body"><div class="md"><p>${esc(rail.description)}</p></div></div>`;
    html += "</div></div>";
    (rail.sections || []).forEach((s) => {
      html += '<div class="spacer"><div class="sidecontentbox">';
      if (s.title) html += `<div class="title"><h1>${esc(s.title)}</h1></div>`;
      html += `<div class="content"><div class="md">${s.html}</div></div></div></div>`;
    });
    return html;
  }

  // ---------- a subreddit's own old-reddit look (testable) --------------
  // Reddit still serves old reddit's own page for /r/x+x/ (r/x combined with itself),
  // logged out too: the subreddit's custom stylesheet, its header image and its OLD
  // sidebar — what old reddit showed, not new Reddit's widgets. Parsed from that page:
  // { name, sr, css, header: { src, alt, title } | null, md, bottom, submits: [{ cls, href, text }] },
  // or null when it isn't old reddit's subreddit page (e.g. an 18+ gate, a banned sub).
  const SUB_CSS_RE = /^https:\/\/([a-z0-9-]+\.)*redditmedia\.com\/[\w\-./%]+\.css$/i;
  const SUB_IMG_RE = /^https:\/\/([a-z0-9-]+\.)*(redditmedia|redditstatic)\.com\/[\w\-./%]+\.(png|jpe?g|gif|webp)$/i;
  function oldSubFromHtml(html) {
    const doc = parseHtmlDoc(html);
    const tb = doc.querySelector(".side .titlebox");
    if (!tb || !doc.getElementById("header-bottom-left")) return null;
    const abs = (u) => String(u || "").trim().replace(/^\/\//, "https://");
    const nameA = tb.querySelector("h1.redditname a") || doc.querySelector("#header .pagename a");
    const name = nameA ? nameA.textContent.trim() : "";
    if (!/^[A-Za-z0-9_]{2,21}$/.test(name)) return null;
    const link = doc.querySelector('link[title="applied_subreddit_stylesheet"]');
    const css = link ? abs(link.getAttribute("href")) : "";
    const img = doc.querySelector("img#header-img");
    const isrc = img ? abs(img.getAttribute("src")) : "";
    const tid = tb.querySelector("input[name='thing_id']");
    const sr = tid && /^t5_[a-z0-9]+$/i.test(tid.getAttribute("value") || "") ? tid.getAttribute("value") : "";
    const md = tb.querySelector(".usertext-body .md");
    const bottom = tb.querySelector(".bottom");
    const submits = [];
    doc.querySelectorAll(".side .sidebox.submit").forEach((b) => {
      const a = b.querySelector("a[href]");
      if (!a) return;
      let u;
      try { u = new URL(a.getAttribute("href"), "https://www.reddit.com"); } catch (e) { return; }
      if (!/(^|\.)reddit\.com$/i.test(u.hostname) || !/^\/r\/[\w]+\/submit\/?$/i.test(u.pathname)) return;
      submits.push({ cls: b.classList.contains("submit-text") ? "submit-text" : "submit-link", href: u.pathname + u.search, text: a.textContent.replace(/\s+/g, " ").trim() });
    });
    // Its listing rows show two subreddit settings — thumbnails on/off, flair before/after the
    // title — and the CSS class each flair text gets (a stylesheet colors .linkflair-<class>).
    const rows = Array.from(doc.querySelectorAll("#siteTable > .thing.link")).filter((t) => !/\bpromoted(link)?\b/.test(t.className));
    const thumbs = rows.length ? rows.some((t) => !!t.querySelector(":scope > .thumbnail")) : null;
    let flairLeft = null;
    const flairClasses = {};
    rows.forEach((t) => {
      const lab = t.querySelector("p.title .linkflairlabel");
      const ta = t.querySelector("p.title a.title");
      if (!lab || !ta) return;
      if (flairLeft === null) flairLeft = !!(lab.compareDocumentPosition(ta) & 4); // label first
      const m = /(?:^|\s)linkflair-([\w-]{1,40})(?:\s|$)/.exec(t.className);
      const txt = lab.textContent.replace(/\s+/g, " ").trim().toLowerCase();
      if (m && txt && Object.keys(flairClasses).length < 200) flairClasses[txt] = m[1];
    });
    return {
      name, sr, thumbs, flairLeft, flairClasses,
      css: SUB_CSS_RE.test(css) ? css : "",
      header: SUB_IMG_RE.test(isrc) ? { src: isrc, alt: img.getAttribute("alt") || name, title: img.getAttribute("title") || "" } : null,
      md: md ? cleanMd(md) : "",
      bottom: bottom ? bottom.textContent.replace(/\s+/g, " ").trim() : "",
      submits,
    };
  }
  // Old reddit's sidebar from that page (after the search box): the submit buttons, the
  // title box (name, join, the sidebar text, "a community for N years"), and the
  // moderators box. Logged in, `about` (about.json) adds readers / users here now and
  // your join state.
  function buildOldSidebar(old, about) {
    const d = (about && about.data) || null;
    const n = old.name;
    let html = "";
    (old.submits || []).forEach((sb) => {
      html += `<div class="spacer"><div class="sidebox submit ${esc(sb.cls)}"><div class="morelink"><a href="${esc(sb.href)}" class="login-required">${esc(sb.text)}</a><div class="nub"></div></div></div></div>`;
    });
    html += '<div class="spacer"><div class="titlebox">';
    html += `<h1 class="hover redditname"><a href="/r/${esc(n)}/" class="hover">${esc(n)}</a></h1>`;
    const sr = (d && d.name) || old.sr || "";
    const subbed = !!(d && d.user_is_subscriber);
    // (logged out it shows too, as on old reddit: clicking asks you to log in)
    html += `<span class="fancy-toggle-button subscribe-button toggle" data-sr="${esc(sr)}" data-subscribers="${esc((d && d.subscribers) || 0)}">` +
      `<a class="option add${subbed ? "" : " active"}" href="javascript:void(0)" role="button">join</a>` +
      `<a class="option remove${subbed ? " active" : ""}" href="javascript:void(0)" role="button">leave</a></span>`;
    if (d) {
      html += `<div class="subscribers"><span class="number">${formatNumber(d.subscribers)}</span> <span class="word">readers</span></div>`;
      const online = d.active_user_count != null ? d.active_user_count : d.accounts_active;
      if (online != null) html += `<div class="users-online"><span class="number">${formatNumber(online)}</span> <span class="word">users here now</span></div>`;
    }
    if (old.md) html += `<div class="usertext"><div class="usertext-body may-blank-within md-container"><div class="md">${old.md}</div></div></div>`;
    if (old.bottom) html += `<div class="bottom">${esc(old.bottom)}</div>`;
    html += "</div></div>";
    html += `<div class="spacer"><div class="sidecontentbox "><div class="title"><h1>MODERATORS</h1></div><ul class="content">` +
      `<li class="message-button centered"><a class="c-btn c-btn-primary login-required" href="/message/compose/?to=/r/${esc(n)}">message the mods</a></li></ul></div></div>`;
    return html;
  }

  // ---------- comment editor + live preview (testable) ------------------
  // Old reddit's comment box (.usertext-edit + .bottom-area) with RES's live preview
  // and "big editor". kind: "top" (new top-level comment), "reply", "edit" or "message"
  // (a reply in the inbox); thing: the fullname it replies to / edits. The runtime sets
  // the textarea's text — it never goes through this HTML.
  function editorHtml(kind, thing) {
    const label = kind === "edit" ? "edit" : kind === "top" ? "write a comment" : "reply";
    return (
      `<form class="usertext orr-editor" data-kind="${esc(kind)}" data-thing="${esc(thing)}" action="#">` +
      `<div class="usertext-edit md-container">` +
      `<div class="md"><textarea rows="1" cols="1" name="text" aria-label="${label}"></textarea></div>` +
      `<div class="bottom-area">` +
      `<span class="help-toggle toggle"><a href="javascript:void(0)" class="orr-ed-help" role="button" aria-expanded="false">formatting help</a></span>` +
      `<a href="javascript:void(0)" class="reddiquette orr-ed-big" role="button" title="a bigger editor with the preview beside it">big editor</a>` +
      `<div class="usertext-buttons">` +
      `<button type="submit" class="save">save</button> ` +
      `<button type="button" class="cancel">cancel</button> ` +
      `<span class="status" role="status" aria-live="polite"></span>` +
      `</div></div>` +
      `<div class="orr-ed-preview-box" hidden><div class="orr-ed-label">preview</div><div class="orr-ed-preview md"></div></div>` +
      `</div></form>`
    );
  }
  // Old reddit's "formatting help" table (static).
  const MARKHELP_HTML =
    `<div class="markhelp orr-markhelp"><table><tbody>` +
    `<tr style="background-color:#ffff99;text-align:center"><td><em>you type:</em></td><td><em>you see:</em></td></tr>` +
    [
      ["*italics*", "<em>italics</em>"],
      ["**bold**", "<b>bold</b>"],
      ["[reddit!](https://reddit.com)", '<a href="https://reddit.com" target="_blank" rel="noopener">reddit!</a>'],
      ["* item 1<br>* item 2<br>* item 3", "<ul><li>item 1</li><li>item 2</li><li>item 3</li></ul>"],
      ["&gt; quoted text", "<blockquote>quoted text</blockquote>"],
      ["Lines starting with four spaces<br>are treated like code:<br><br><span class=\"spaces\">&nbsp;&nbsp;&nbsp;&nbsp;</span>if 1 * 2 &lt; 3:<br><span class=\"spaces\">&nbsp;&nbsp;&nbsp;&nbsp;</span>print \"hello, world!\"",
        "Lines starting with four spaces<br>are treated like code:<pre>if 1 * 2 &lt; 3:\n    print \"hello, world!\"</pre>"],
      ["~~strikethrough~~", "<del>strikethrough</del>"],
      ["super^script", "super<sup>script</sup>"],
      ["&gt;!spoiler!&lt;", '<span class="md-spoiler-text revealed">spoiler</span>'],
      ["`inline code`", "<code>inline code</code>"],
    ].map((r) => `<tr><td>${r[0]}</td><td>${r[1]}</td></tr>`).join("") +
    `</tbody></table></div>`;

  // A live preview of Reddit markdown while you type (Reddit renders the real thing
  // once it's posted). Covers what comments mostly use: paragraphs, emphasis,
  // strikethrough, superscript, spoilers, code, links, r/ and u/ links, quotes,
  // lists, headings, rules and tables. Text is escaped before any markup is added,
  // and links must be http(s) or on reddit, so a preview can't inject anything.
  function mdPreview(src) {
    const lines = String(src == null ? "" : src).replace(/\u0000/g, "").replace(/\r\n?/g, "\n").replace(/\t/g, "    ").split("\n");
    return mdBlocks(lines, 0);
  }
  const MD_LIST_ITEM = /^( {0,3})([*+-]|\d{1,9}[.)])\s+(.*)$/;
  function mdBlocks(lines, depth) {
    if (depth > 6) return "<p>" + mdInline(lines.join("\n")) + "</p>";
    let out = "", para = [], i = 0;
    const flush = () => { if (para.length) { out += "<p>" + mdInline(para.join("\n")) + "</p>"; para = []; } };
    while (i < lines.length) {
      const line = lines[i];
      if (!line.trim()) { flush(); i++; continue; }
      let m = /^ {0,3}(```|~~~)/.exec(line);
      if (m) { // fenced code
        flush();
        const code = [];
        i++;
        while (i < lines.length && lines[i].trim().indexOf(m[1]) !== 0) code.push(lines[i++]);
        i++;
        out += "<pre><code>" + esc(code.join("\n")) + "</code></pre>";
        continue;
      }
      if (!para.length && /^ {4}/.test(line)) { // indented code
        const code = [];
        while (i < lines.length && (/^ {4}/.test(lines[i]) || !lines[i].trim())) code.push(lines[i++].slice(4));
        while (code.length && !code[code.length - 1].trim()) code.pop();
        out += "<pre><code>" + esc(code.join("\n")) + "</code></pre>";
        continue;
      }
      if (/^ {0,3}([-*_])( *\1){2,} *$/.test(line)) { flush(); out += "<hr>"; i++; continue; }
      m = /^ {0,3}(#{1,6})\s*(.*?)\s*#*\s*$/.exec(line);
      if (m && m[2]) { flush(); out += `<h${m[1].length}>${mdInline(m[2])}</h${m[1].length}>`; i++; continue; }
      if (/^ {0,3}>(?!!)/.test(line)) { // quote (">!" at a line start is a spoiler)
        flush();
        const q = [];
        while (i < lines.length && /^ {0,3}>(?!!)/.test(lines[i])) q.push(lines[i++].replace(/^ {0,3}> ?/, ""));
        out += "<blockquote>" + mdBlocks(q, depth + 1) + "</blockquote>";
        continue;
      }
      m = MD_LIST_ITEM.exec(line);
      if (m) {
        flush();
        const ordered = /\d/.test(m[2]);
        const indent = m[1].length; // deeper-indented items belong to a nested list
        const sibling = (im) => im && im[1].length <= indent + 1 && /\d/.test(im[2]) === ordered;
        const items = [];
        let cur = null, loose = false;
        while (i < lines.length) {
          const l = lines[i];
          const im = MD_LIST_ITEM.exec(l);
          if (sibling(im)) { cur = [im[3]]; items.push(cur); i++; continue; }
          if (!l.trim()) { // a blank line ends the list unless more of it follows
            const nx = lines[i + 1];
            if (nx !== undefined && (new RegExp("^ {" + (indent + 2) + ",}\\S").test(nx) || sibling(MD_LIST_ITEM.exec(nx)))) { cur.push(""); loose = true; i++; continue; }
            break;
          }
          if (im && im[1].length <= indent + 1) break; // the other kind of list
          if (/^ {2,}/.test(l) || !/^ {0,3}(#|>|```|~~~)/.test(l)) { cur.push(l.replace(new RegExp("^ {1," + (indent + 4) + "}"), "")); i++; continue; }
          break;
        }
        const tag = ordered ? "ol" : "ul";
        out += `<${tag}>` + items.map((it) => {
          const inner = mdBlocks(it, depth + 1);
          return "<li>" + (loose ? inner : inner.replace(/^<p>([\s\S]*?)<\/p>/, "$1")) + "</li>";
        }).join("") + `</${tag}>`;
        continue;
      }
      const sep = lines[i + 1];
      if (line.indexOf("|") >= 0 && sep !== undefined && sep.indexOf("-") >= 0 && /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(sep)) {
        flush(); // table: a header row, then |---|:---:|
        const cells = (l) => l.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
        const aligns = cells(sep).map((c) => (/^:-+:$/.test(c) ? "center" : /-:$/.test(c) ? "right" : /^:-/.test(c) ? "left" : ""));
        const al = (k) => (aligns[k] ? ` align="${aligns[k]}"` : "");
        let t = "<table><thead><tr>" + cells(line).map((c, k) => `<th${al(k)}>${mdInline(c)}</th>`).join("") + "</tr></thead><tbody>";
        i += 2;
        while (i < lines.length && lines[i].trim() && lines[i].indexOf("|") >= 0) {
          t += "<tr>" + cells(lines[i]).map((c, k) => `<td${al(k)}>${mdInline(c)}</td>`).join("") + "</tr>";
          i++;
        }
        out += t + "</tbody></table>";
        continue;
      }
      para.push(line);
      i++;
    }
    flush();
    return out;
  }
  // A link target the preview may use: http(s), www., or a path on reddit
  // ("/r/x", "r/x", "/u/x"). `u` arrives HTML-escaped.
  function mdSafeHref(u) {
    const raw = String(u).replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
    if (/^https?:\/\/[^\s]/i.test(raw)) return raw;
    if (/^www\./i.test(raw)) return "https://" + raw;
    if (/^\/(?!\/)/.test(raw)) return raw;
    if (/^(r|u|user)\//i.test(raw)) return "/" + raw;
    if (MAILTO_RE.test(raw)) return raw;
    return null;
  }
  function mdInline(text) {
    const tokens = [];
    const keep = (html) => "\u0000" + (tokens.push(html) - 1) + "\u0000";
    let s = String(text);
    s = s.replace(/\\([\\`*_{}[\]()#+\-.!>~^|<&])/g, (m, c) => keep(esc(c))); // backslash escapes
    s = s.replace(/(`+)([\s\S]*?[^`])\1(?!`)/g, (m, f, code) => keep("<code>" + esc(code.trim()) + "</code>"));
    s = esc(s);
    s = s.replace(/&amp;(#\d{1,7}|#x[0-9a-f]{1,6}|[a-z][a-z0-9]{1,31});/gi, "&$1;"); // entities the author typed
    s = s.replace(/\[([^\]\n]+)\]\(\s*([^\s)]+)(?:\s+&quot;[^\n]*?&quot;)?\s*\)/g, (m, label, url) => {
      const href = mdSafeHref(url);
      return href ? keep(`<a href="${esc(href)}" target="_blank" rel="noopener nofollow">${mdEmph(label)}</a>`) : m;
    });
    s = s.replace(/(^|[\s(])((?:https?:\/\/|www\.)[^\s<\u0000]*[^\s<\u0000.,:;!?)'*_~])/gi, (m, pre, url) => {
      const href = mdSafeHref(url);
      return href ? pre + keep(`<a href="${esc(href)}" target="_blank" rel="noopener nofollow">${url}</a>`) : m;
    });
    s = s.replace(/(^|[^\w.%+\-/\u0000])([A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,24})(?![\w-])/g,
      (m, pre, em) => pre + keep(`<a href="mailto:${esc(em)}">${esc(em)}</a>`)); // emails, like Reddit
    s = s.replace(/(^|[^\w/\u0000])(\/?)((?:r|u)\/[A-Za-z0-9_][A-Za-z0-9_-]{1,20})(?![\w-])/g,
      (m, pre, slash, path) => pre + keep(`<a href="/${path}">${slash}${path}</a>`));
    s = mdEmph(s).replace(/ {2,}\n/g, "<br>");
    for (let n = 0; n < 4 && s.indexOf("\u0000") >= 0; n++) s = s.replace(/\u0000(\d+)\u0000/g, (m, k) => tokens[+k] || "");
    return s;
  }
  // Emphasis on already-escaped text (the tags added are fixed strings).
  function mdEmph(s) {
    return s
      .replace(/&gt;!(?=\S)([\s\S]*?\S)!&lt;/g, '<span class="md-spoiler-text">$1</span>')
      .replace(/~~(?=\S)([\s\S]*?\S)~~/g, "<del>$1</del>")
      .replace(/(\*\*\*|___)(?=\S)([\s\S]*?\S)\1/g, "<strong><em>$2</em></strong>")
      .replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, "<strong>$2</strong>")
      .replace(/\*(?=\S)([\s\S]*?\S)\*/g, "<em>$1</em>")
      .replace(/(^|[^\w])_(?=\S)([\s\S]*?\S)_(?!\w)/g, "$1<em>$2</em>")
      .replace(/\^\(([^)\n]*)\)/g, "<sup>$1</sup>")
      .replace(/\^([^\s^(<\u0000]+)/g, "<sup>$1</sup>");
  }

  // ---------- inbox (testable) ------------------------------------------
  // Old reddit's /message/ pages, from /message/<box>.json (logged in).
  const MESSAGE_TABS = [["inbox", "all"], ["unread", "unread"], ["messages", "messages"], ["comments", "comment replies"],
    ["selfreply", "post replies"], ["mentions", "username mentions"], ["sent", "sent"]];
  function messageTabmenuHtml(where) {
    return `<ul class="tabmenu">` + MESSAGE_TABS.map(([w, label]) =>
      `<li class="${w === where ? "selected" : ""}"><a class="choice" href="/message/${w}/">${label}</a></li>`).join("") + `</ul>`;
  }
  // The post a comment-reply's context link points into (".../comments/<id>/<slug>/<comment>/?context=3").
  function messagePostPath(context) {
    const m = /^(\/r\/[^/]+\/comments\/[a-z0-9]+\/[^/?#]*\/?)/i.exec(String(context || ""));
    return m ? m[1].replace(/\/?$/, "/") : "";
  }
  // One inbox item: a comment reply / mention (t1, was_comment) or a private message (t4,
  // with its replies nested). opts.sent: the "sent" box (to <dest> instead of from <author>).
  function buildMessage(d, opts) {
    opts = opts || {};
    const isComment = !!d.was_comment;
    const bodyHtml = d.body_html ? d.body_html : d.body ? `<div class="md"><p>${esc(d.body)}</p></div>` : "";
    const ctx = /^\/(?!\/)/.test(d.context || "") ? d.context : ""; // (always a path on reddit)
    const postPath = isComment ? messagePostPath(ctx) : "";
    const kind = { comment_reply: "comment reply", post_reply: "post reply", username_mention: "username mention" }[d.type] || d.subject || "";
    const subject = isComment
      ? `${esc(kind)} <a class="title" href="${esc(postPath || ctx)}">${esc(d.link_title || "")}</a>`
      : esc(d.subject || "(no subject)");
    const who = opts.sent
      ? `to ${d.dest ? `<a href="/user/${esc(d.dest)}" class="author">${esc(d.dest)}</a>` : "[unknown]"}`
      : `from ${authorHtml(d.author || "[deleted]")}`;
    const via = d.subreddit ? ` via <a href="/r/${esc(d.subreddit)}/" class="subreddit">r/${esc(d.subreddit)}</a>` : "";
    const a = (cls, label) => `<a href="javascript:void(0)" class="${cls}" role="button">${label}</a>`;
    let buttons = "";
    if (isComment) {
      buttons += `<li class="first"><a href="${esc(ctx)}" class="bylink">context</a></li>`;
      if (postPath) buttons += `<li><a href="${esc(postPath)}" class="bylink">full comments${d.num_comments != null ? ` (${esc(d.num_comments)})` : ""}</a></li>`;
    }
    if (!opts.sent) {
      buttons += `<li class="${buttons ? "" : "first"}">${a("orr-markread", d.new ? "mark read" : "mark unread")}</li>`;
      buttons += `<li>${a("orr-reply orr-msg-reply", "reply")}</li>`;
    }
    const kids = childrenOf(d.replies);
    const childHtml = kids.map((c) => (c.data ? buildMessage(c.data, opts) : "")).join("");
    const vs = voteState(d);
    return (
      `<div class="thing message${d.new ? " new" : ""}${isComment ? " was-comment" : ""} id-${esc(d.name)}" id="thing_${esc(d.name)}"` +
      ` data-fullname="${esc(d.name)}" data-author="${esc(d.author || "")}" data-subreddit="${esc(d.subreddit || "")}"` +
      `${d.new ? ' data-new="true"' : ""}${isComment && d.score != null ? ` data-score="${esc(d.score)}"` : ""}>` +
      `<p class="subject">${subject}</p>` +
      (isComment ? midcolHtml(d, "") : "") +
      `<div class="entry ${vs}">` +
      `<p class="tagline"><span class="head">${who}${via} sent ${timeHtml(d.created_utc, opts.nowMs)}</span></p>` +
      `<div class="usertext-body">${bodyHtml}</div>` +
      `<ul class="flat-list buttons">${buttons}</ul>` +
      `</div>` +
      `<div class="child">${childHtml}</div>` +
      `<div class="clearleft"></div></div>`
    );
  }
  function buildMessagesPage(route, json, opts) {
    opts = opts || {};
    const listing = (json && json.data) || {};
    const children = listing.children || [];
    const startCount = opts.startCount || 0;
    const items = children.map((c) => (c.data ? buildMessage(c.data, { sent: route.where === "sent", nowMs: opts.nowMs }) : "")).join("");
    const count = startCount + children.length;
    const inner =
      buildHeader({
        tabmenu: messageTabmenuHtml(route.where),
        pageName: "messages",
        pageHref: "/message/inbox/",
        me: opts.me,
        route: { scope: "message" },
      }) +
      `<div class="side" role="complementary">${sideSearchHtml({ scope: "message" })}</div>` +
      `<a name="content"></a>` +
      `<div class="content" role="main">` +
      `<div id="siteTable" class="sitetable">` +
      (items || `<div class="thing"><p class="orr-empty">there doesn't seem to be anything here</p></div>`) +
      `</div>` +
      navButtonsHtml({ basePath: route.basePath }, listing, count, null, "") +
      `</div>`;
    return { className: "messages-page", inner };
  }

  // ---------- comments page builders (testable) ------------------------

  const COMMENT_SORTS = ["best", "top", "new", "controversial", "old", "qa"];

  // The thread's suggested sort (suggested_sort: Reddit's names) as one of COMMENT_SORTS, or "".
  function suggestedSortOf(post) {
    const s = String((post && post.suggested_sort) || "").toLowerCase();
    const name = s === "confidence" ? "best" : s;
    return COMMENT_SORTS.indexOf(name) >= 0 ? name : "";
  }
  // `suggested`: no sort was asked for, and the thread's moderators picked this one — the
  // comments come in that order, so it's the one marked, "(suggested)" like old reddit.
  function commentSortMenuHtml(permalink, currentSort, suggested) {
    const cur = currentSort || suggested || "best";
    const links = COMMENT_SORTS.map((s) => {
      const sel = s === cur;
      return `<a href="${esc(permalink)}?sort=${s}"${sel ? ' style="font-weight:bold;text-decoration:underline"' : ""}>${s}</a>` +
        (sel && !currentSort && suggested ? ' <span class="orr-suggested-sort">(suggested)</span>' : "");
    }).join(' <span class="separator">&middot;</span> ');
    // "collapse all" folds every top-level comment to one line (issue #33; also the [ key);
    // it turns into "expand all" when they're all folded. Hidden while there are no comments.
    const all = `<span class="orr-collapse-all-wrap" hidden> <span class="separator">|</span> ` +
      `<a href="javascript:void(0)" class="orr-collapse-all" role="button" title="fold every comment to one line; click a comment's [+] to open it">collapse all</a></span>`;
    return `<div class="menuarea" style="padding:5px 10px;font-size:small">sorted by: ${links}${all}</div>`;
  }

  function childrenOf(replies) {
    if (replies && replies.data && Array.isArray(replies.data.children)) return replies.data.children;
    return [];
  }

  // Every reply under a comment, loaded or still behind a "load more comments" stub —
  // old reddit's "(N children)" on a collapsed comment.
  function countReplies(replies) {
    return childrenOf(replies).reduce((n, k) =>
      n + (k.kind === "t1" ? 1 + countReplies(k.data && k.data.replies) : k.kind === "more" ? (k.data && k.data.count) || 0 : 0), 0);
  }

  function buildMore(d, linkId) {
    const count = d.count || 0;
    if (d.partial) {
      // Logged-out fallback: a stub that loads one of Reddit's more-comments HTML partials.
      const n = count ? ` (${esc(count)} ${count === 1 ? "reply" : "replies"})` : "";
      return (
        `<div class="morecomments"><a href="#" class="orr-more" data-link="${esc(linkId)}"` +
        ` data-partial="${esc(d.partial)}" data-cursor="${esc(d.cursor || "")}">load more comments${n}</a></div>`
      );
    }
    if (!d.children || !d.children.length) {
      return `<div class="morecomments"><a href="#" class="orr-more" data-link="${esc(linkId)}" data-parent="${esc(d.parent_id || "")}">continue this thread &rarr;</a></div>`;
    }
    return (
      `<div class="morecomments"><a href="#" class="orr-more" data-link="${esc(linkId)}"` +
      ` data-children="${esc(d.children.join(","))}" data-count="${esc(count)}">` +
      `load more comments (${esc(count)} ${count === 1 ? "reply" : "replies"})</a></div>`
    );
  }

  function buildComment(d, opts) {
    opts = opts || {};
    const pts = d.score_hidden ? "score hidden" : `${esc(d.score)} point${d.score === 1 ? "" : "s"}`;
    const bodyHtml = d.body_html ? d.body_html : d.body ? `<div class="md"><p>${esc(d.body)}</p></div>` : "";
    const kids = childrenOf(d.replies);
    const childHtml = kids.length ? buildCommentTree(kids, opts.linkId, opts.nowMs) : "";
    const vs = voteState(d);
    const nKids = countReplies(d.replies); // shown only while collapsed (CSS)
    const numChildren = nKids ? ` <span class="numchildren">(${nKids} ${nKids === 1 ? "child" : "children"})</span>` : "";
    // Folded from the start where Reddit says so (a moderator's sticky set to collapse, a score
    // below the threshold…), like old reddit; its [+] opens it. (Not a deleted comment: Reddit
    // folds those too, and the replies under one are what's left to read.)
    const folded = !!d.collapsed && d.author !== "[deleted]" && d.collapsed_reason_code !== "DELETED";
    return (
      `<div class="thing comment${d.stickied ? " stickied" : ""}${folded ? " collapsed" : ""} id-${esc(d.name)}" id="thing_${esc(d.name)}" data-fullname="${esc(d.name)}" data-author="${esc(d.author)}" data-created="${esc(d.created_utc || 0)}"` +
      ` data-subreddit="${esc(d.subreddit || "")}"${d.score_hidden ? "" : ` data-score="${esc(d.score)}"`}${accountDataAttrs(d)}>` +
      `<span class="rank"></span>` +
      midcolHtml(d, "") +
      `<div class="entry ${vs}">` +
      `<p class="tagline"><a href="javascript:void(0)" class="expand" role="button" ` +
      (folded ? `aria-expanded="false" aria-label="expand comment">[+]</a> ` : `aria-expanded="true" aria-label="collapse">[&ndash;]</a> `) +
      authorHtml(d.author, d.distinguished, d.subreddit) + cakeDayHtml(d) +
      flairSpan("flair" + flairCssClasses("flair", d.author_flair_css_class), d.author_flair_text, d.author_flair_richtext, d.author_flair_background_color, d.author_flair_text_color) +
      ` <span class="score ${vs}">${pts}</span> ` +
      `${timeHtml(d.created_utc, opts.nowMs)}${editedHtml(d.edited, opts.nowMs)}` +
      // pinned to the top by the subreddit's moderators (old reddit's CSS puts "- " before it)
      (d.stickied ? ` <span class="stickied-tagline" title="selected by this subreddit's moderators">stickied comment</span>` : "") +
      `${numChildren}</p>` +
      `<div class="usertext-body">${bodyHtml}</div>` +
      `<ul class="flat-list buttons"><li class="first"><a href="${esc(d.permalink || "")}" class="bylink">permalink</a></li>${actionButtonsHtml(d, "comment")}</ul>` +
      `</div>` +
      `<div class="child">${childHtml}</div>` +
      `<div class="clearleft"></div></div>`
    );
  }

  function buildCommentTree(children, linkId, nowMs) {
    return (children || [])
      .map((c) => {
        if (c.kind === "t1") return buildComment(c.data, { linkId, nowMs });
        if (c.kind === "more") return buildMore(c.data, linkId);
        return "";
      })
      .join("");
  }

  // Old reddit's box beside a thread: the day it was posted, its points and how many of the
  // votes were up, and its short link.
  function linkInfoHtml(post) {
    const t = post.created_utc;
    const day = t ? new Date(t * 1000) : null;
    const date = day && !isNaN(day.getTime())
      ? `<div class="date"><span>this post was submitted on </span><time datetime="${esc(day.toISOString())}" title="${esc(exactTime(t))}">` +
        `${day.getDate()} ${MONTH_NAMES[day.getMonth()]} ${day.getFullYear()}</time></div>` : "";
    const hidden = post.score_hidden || post.hide_score || typeof post.score !== "number";
    const ratio = typeof post.upvote_ratio === "number" ? ` (${Math.round(post.upvote_ratio * 100)}% upvoted)` : "";
    const score = hidden ? "" : `<div class="score"><span class="number">${esc(post.score.toLocaleString("en-US"))}</span> ` +
      `<span class="word">point${post.score === 1 ? "" : "s"}</span>${ratio}</div>`;
    const id = /^[a-z0-9]+$/i.test(post.id || "") ? post.id : "";
    const short = id ? `<div class="shortlink">shortlink: <input type="text" value="https://redd.it/${esc(id)}" readonly id="shortlink-text" aria-label="short link to this post"></div>` : "";
    return date || score || short ? `<div class="spacer"><div class="linkinfo">${date}${score}${short}</div></div>` : "";
  }

  // Build the full old-reddit comments page from the [post, comments] JSON array.
  function buildCommentsBody(data, opts) {
    opts = opts || {};
    const postListing = data && data[0] && data[0].data;
    const commentsListing = data && data[1] && data[1].data;
    const post = postListing && postListing.children && postListing.children[0] && postListing.children[0].data;
    const comments = (commentsListing && commentsListing.children) || [];
    const linkId = post ? post.name : "";
    const sub = post ? post.subreddit : opts.sub || "";
    const permalink = post ? post.permalink : opts.permalink || "";

    const postHtml = post ? buildItem(post, { rank: "", showSub: false, expandText: true, nowMs: opts.nowMs }) : "";
    const treeHtml = buildCommentTree(comments, linkId, opts.nowMs);
    const closed = !!(post && (post.archived || post.locked));

    const inner =
      buildHeader({
        tabmenu: `<ul class="tabmenu"><li class="selected"><a class="choice" href="${esc(permalink)}">comments</a></li></ul>`,
        pageName: "r/" + sub,
        pageHref: "/r/" + sub + "/",
        me: opts.me,
        route: { scope: "sub", sub },
      }) +
      `<div class="side" role="complementary">${sideSearchHtml({ scope: "sub", sub })}${post ? linkInfoHtml(post) : ""}</div>` +
      `<a name="content"></a>` +
      `<div class="content" role="main">` +
      `<div id="siteTable" class="sitetable">${postHtml}</div>` +
      `<div class="commentarea${closed ? " orr-noreply" : ""}">` +
      commentSortMenuHtml(permalink, opts.sort, suggestedSortOf(post)) +
      (post && post.contest_mode
        ? `<div class="infobar orr-contest-mode">this thread is in contest mode: its comments come in random order, and their scores are hidden.</div>`
        : "") +
      // logged in: old reddit's comment box (filled in by the runtime), or why there isn't one
      (closed
        ? `<div class="orr-li-only orr-closed-note">${post.archived
          ? "this is an archived post. you won't be able to vote or comment."
          : "comments are locked."}</div>`
        : linkId ? `<div class="orr-li-only orr-topform" data-thing="${esc(linkId)}"></div>` : "") +
      (opts.singleComment
        ? `<div class="infobar">you are viewing a single comment's thread. <a href="${esc(permalink)}">view the rest of the comments &rarr;</a></div>`
        : "") +
      `<div class="sitetable nestedlisting">${treeHtml || '<div class="thing">No comments yet.</div>'}</div>` +
      `</div></div>`;

    return { className: "comments-page", inner, sub, linkId };
  }

  // ---------- user profile builders (testable) -------------------------

  // "gilded" dropped — Reddit's API 404s it for other users (issue #25).
  const USER_TABS = ["overview", "submitted", "comments"];
  // Only you can see these, on your own profile (logged in).
  const OWN_USER_TABS = ["saved", "upvoted", "downvoted", "hidden"];
  // User pages sort via a ?sort= query param (like comments), not a path segment
  // like subreddit listings. top/controversial also take a time window (?t=).
  const USER_SORTS = ["new", "hot", "top", "controversial"];

  function userTabmenuHtml(route, myName) {
    const own = !!myName && myName.toLowerCase() === String(route.name || "").toLowerCase();
    const lis = (own ? USER_TABS.concat(OWN_USER_TABS) : USER_TABS).map((name) => {
      const href = "/user/" + route.name + (name === "overview" ? "/" : "/" + name + "/");
      const sel = route.section === name ? " selected" : "";
      return `<li class="${sel}"><a class="choice" href="${href}">${name}</a></li>`;
    }).join("");
    return `<ul class="tabmenu">${lis}</ul>`;
  }

  // Old-reddit-style "sorted by:" menu for a user page (issue #25). Sort is a
  // ?sort= query param; top/controversial additionally get a "links from:" window.
  function userSortMenuHtml(route, currentSort, currentT) {
    const cur = USER_SORTS.indexOf(currentSort) >= 0 ? currentSort : "new";
    const base = "/user/" + route.name + (route.section === "overview" ? "/" : "/" + route.section + "/");
    const boldSel = ' style="font-weight:bold;text-decoration:underline"';
    const sortLinks = USER_SORTS.map((s) => {
      const tq = (s === "top" || s === "controversial") && currentT ? "&t=" + esc(currentT) : "";
      return `<a href="${base}?sort=${s}${tq}"${s === cur ? boldSel : ""}>${s}</a>`;
    }).join(' <span class="separator">&middot;</span> ');
    let html = `<div class="menuarea" style="padding:5px 10px;font-size:small">sorted by: ${sortLinks}`;
    if (cur === "top" || cur === "controversial") {
      const tcur = currentT || "all"; // reddit's default window for a user's top/controversial
      const timeLinks = TIMES.map(([val, label]) =>
        `<a href="${base}?sort=${cur}&t=${val}"${val === tcur ? boldSel : ""}>${label}</a>`
      ).join(' <span class="separator">&middot;</span> ');
      html += ` <span class="separator">&middot;</span> links from: ${timeLinks}`;
    }
    return html + `</div>`;
  }

  // A comment as shown on a user page: with "on <post> in r/<sub>" context.
  function buildUserComment(d, opts) {
    opts = opts || {};
    const pts = d.score_hidden ? "score hidden" : `${esc(d.score)} point${d.score === 1 ? "" : "s"}`;
    const bodyHtml = d.body_html ? d.body_html : d.body ? `<div class="md"><p>${esc(d.body)}</p></div>` : "";
    const linkPermalink = d.permalink || d.link_permalink || "";
    const sub = d.subreddit || "";
    const vs = voteState(d);
    return (
      `<div class="thing comment id-${esc(d.name)}" id="thing_${esc(d.name)}" data-fullname="${esc(d.name)}"` +
      ` data-author="${esc(d.author)}" data-subreddit="${esc(sub)}"${d.score_hidden ? "" : ` data-score="${esc(d.score)}"`}${accountDataAttrs(d)}>` +
      midcolHtml(d, `<div class="score ${vs}">${esc(d.score)}</div>`) +
      `<div class="entry ${vs}">` +
      `<p class="tagline">${authorHtml(d.author, d.distinguished, sub)} ` +
      `<span class="score ${vs}">${pts}</span> ${timeHtml(d.created_utc, opts.nowMs)}${editedHtml(d.edited, opts.nowMs)} ` +
      `on <a href="${esc(linkPermalink)}" class="bylink">${esc(d.link_title || "a post")}</a> ` +
      `in <a href="/r/${esc(sub)}/" class="subreddit">r/${esc(sub)}</a></p>` +
      `<div class="usertext-body">${bodyHtml}</div>` +
      `<ul class="flat-list buttons"><li class="first"><a href="${esc(linkPermalink)}" class="bylink">permalink</a></li>${actionButtonsHtml(d, "comment")}</ul>` +
      `</div><div class="clearleft"></div></div>`
    );
  }

  // A profile with nothing to show. One marked mature (fetchUserHtml's orr_ageLogin) says, as
  // Reddit does, that you have to log in to confirm your age, with a link that brings you back.
  function userEmptyHtml(route, json, me) {
    if (json && json.orr_ageLogin && !meIdentity(me)) {
      const dest = location.origin + route.basePath + "/";
      return `<div class="thing orr-login-to-see"><p>u/${esc(route.name)}'s profile may contain sensitive or adult content. ` +
        `To see it, <a href="/login/?dest=${esc(encodeURIComponent(dest))}" class="login-required">log in</a> to confirm your age.</p></div>`;
    }
    return `<div class="thing">${esc((json && json.orr_emptyText) || "Nothing here.")}</div>`;
  }

  function buildUserPage(route, json, opts) {
    opts = opts || {};
    const listing = (json && json.data) || {};
    const children = listing.children || [];
    const startRank = (opts.startCount || 0) + 1;
    const items = children
      .map((c, i) => {
        if (c.kind === "t3") return buildItem(c.data, { rank: startRank + i, odd: i % 2 === 0, showSub: true, expandoButton: true, nowMs: opts.nowMs });
        if (c.kind === "t1") return buildUserComment(c.data, { nowMs: opts.nowMs });
        return "";
      })
      .join("");
    const count = (startRank - 1) + children.length;
    const timed = opts.sort === "top" || opts.sort === "controversial";
    let navExtra = "";
    if (opts.sort) navExtra += "&sort=" + encodeURIComponent(opts.sort);
    if (opts.t && timed) navExtra += "&t=" + encodeURIComponent(opts.t);
    const inner =
      buildHeader({
        tabmenu: userTabmenuHtml(route, (meIdentity(opts.me) || {}).name),
        pageName: route.name,
        pageHref: "/user/" + route.name + "/",
        me: opts.me,
        route: { scope: "user" },
      }) +
      `<div class="side" role="complementary">${sideSearchHtml({ scope: "user" })}</div>` +
      `<a name="content"></a>` +
      `<div class="content" role="main">` +
      userSortMenuHtml(route, opts.sort, opts.t) +
      `<div id="siteTable" class="sitetable">` +
      (items || userEmptyHtml(route, json, opts.me)) +
      `</div>` +
      navButtonsHtml({ basePath: route.basePath }, listing, count, null, navExtra) +
      `</div>`;
    return { className: "profile-page", inner };
  }

  function buildUserSidebar(about) {
    const d = (about && about.data) || {};
    const name = d.name || "";
    const cake = d.created_utc ? new Date(d.created_utc * 1000).toISOString().slice(0, 10) : "";
    let html = '<div class="spacer"><div class="titlebox">';
    html += `<h1 class="redditname"><a class="hover" href="/user/${esc(name)}/">u/${esc(name)}</a></h1>`;
    html += `<div class="karma"><span class="number">${formatNumber(d.link_karma)}</span> post karma</div>`;
    html += `<div class="karma comment-karma"><span class="number">${formatNumber(d.comment_karma)}</span> comment karma</div>`;
    if (cake) html += `<div class="bottom">cake day <span class="date">${esc(cake)}</span></div>`;
    html += "</div></div>";
    return html;
  }

  // ---------- shared header (testable) ---------------------------------

  // Normalize /api/me.json (modern FLAT shape me.name, OR classic {data:{}}) to an
  // identity, or null when logged out. (The modhash for writes is read separately: myModhash.)
  function meIdentity(me) {
    const d = me && me.name ? me : (me && me.data) || null;
    if (!d || !d.name) return null;
    const link = d.link_karma || 0;
    const comment = d.comment_karma || 0;
    return {
      name: d.name,
      linkKarma: link,
      commentKarma: comment,
      totalKarma: d.total_karma != null ? d.total_karma : link + comment,
      inbox: d.inbox_count || 0,
      hasMail: !!d.has_mail || (d.inbox_count || 0) > 0,
      isGold: !!d.is_gold,
    };
  }

  function userbarLoggedIn(id) {
    const karmaTitle = `post karma: ${formatNumber(id.linkKarma)} / comment karma: ${formatNumber(id.commentKarma)}`;
    const mailCls = id.hasMail ? "havemail" : "nohavemail";
    const badge = id.inbox > 0 ? `<span class="message-count">${esc(id.inbox)}</span>` : "";
    return (
      `<div id="header-bottom-right">` +
      `<span class="user"><a href="/user/${esc(id.name)}" class="hover">${esc(id.name)}</a>` +
      ` <span class="userkarma" title="${esc(karmaTitle)}">${formatNumber(id.totalKarma)}</span></span>` +
      `<span class="separator">|</span>` +
      `<a href="/message/inbox/" id="mail" class="${mailCls}" title="${id.hasMail ? "new mail!" : "no new mail"}">${badge}</a>` +
      `<span class="separator">|</span>` +
      `<a href="/prefs" class="pref-lang">preferences</a>` +
      `<span class="separator">|</span>` +
      `<a href="/logout" id="logout">logout</a>` +
      `</div>`
    );
  }

  function userbarLoggedOut() {
    return (
      `<div id="header-bottom-right"><span class="user">Want to join? ` +
      `<a href="/login" class="login-required login-link">Log in</a> or ` +
      `<a href="/register" class="register-link">sign up</a> in seconds.</span>` +
      `</div>`
    );
  }

  const DEFAULT_SRBAR = ["AskReddit", "funny", "pics", "science", "worldnews", "videos", "gaming", "aww", "todayilearned", "news"];

  // The links of one of the top bar's lists, old reddit's way: <li>s with a "-" before
  // every one but the first.
  function srBarItems(links, cur) {
    return links.map(([href, label], i) =>
      `<li>${i ? '<span class="separator">-</span>' : ""}<a href="${esc(href)}" class="choice${label.toLowerCase() === cur ? " selected" : ""}">${esc(label)}</a></li>`
    ).join("");
  }
  function srBarHtml(route) {
    const cur = route && route.scope === "sub" ? String(route.sub || "").toLowerCase() : route && route.scope === "saved" ? "saved" : "";
    return (
      `<div id="sr-header-area"><div class="width-clip"><div class="sr-list">` +
      // ("saved": logged out, the add-on's own page of the threads you saved; logged in, your
      // profile's saved tab — patchHeader points it there)
      `<ul class="flat-list sr-bar hover">${srBarItems([["/r/popular/", "popular"], ["/r/all/", "all"], ["/users/", "users"], ["/saved/", "saved"]], cur)}</ul>` +
      `<span class="separator">&nbsp;|&nbsp;</span>` +
      `<ul class="flat-list sr-bar hover" id="sr-bar">${srBarItems(DEFAULT_SRBAR.map((s) => ["/r/" + s + "/", s]), cur)}</ul>` +
      `</div></div></div>`
    );
  }

  function isRealSub(sub) {
    return !!sub && sub !== "all" && sub !== "popular" && !/[+\-]/.test(sub);
  }

  function searchFormHtml(route, query) {
    const inSub = route && route.scope === "sub" && isRealSub(route.sub);
    const action = inSub ? "/r/" + route.sub + "/search" : "/search";
    // "limit to r/x" shown right below the search bar (old reddit hides it in
    // #searchexpando; per request we keep it visible).
    const restrict = inSub
      ? `<div class="orr-restrict" style="font-size:11px;margin-top:4px"><label><input type="checkbox" name="restrict_sr" value="1"> limit my search to r/${esc(route.sub)}</label></div>`
      : "";
    return (
      `<form id="search" action="${esc(action)}" method="get" role="search">` +
      `<input type="text" name="q" placeholder="search" value="${esc(query || "")}">` +
      `<input type="submit" value="">` +
      restrict +
      `</form>`
    );
  }

  // The full old-reddit header. Caller supplies pageName/pageHref + a pre-built
  // tabmenu; `me` is the /api/me.json blob (undefined → logged-out, then patched).
  function buildHeader(opts) {
    opts = opts || {};
    const id = meIdentity(opts.me);
    // On a real single-subreddit page, this is the only "r/name" text on
    // screen you can act on without a listing mixing in other subs (e.g.
    // typing the URL directly) — give it the same .subreddit class the
    // hover-card favorite/filter controls already key off elsewhere.
    const subClass = opts.route && opts.route.scope === "sub" ? ' class="subreddit"' : "";
    // Old reddit's page names: "technology" (no "r/"), "multi" for a combined r/a+b, none
    // on the front page.
    let pageName = opts.pageName == null ? "reddit.com" : String(opts.pageName);
    const rm = /^r\/(.+)$/i.exec(pageName);
    if (rm) pageName = /\+/.test(rm[1]) ? "multi" : rm[1];
    if (pageName === "reddit.com") pageName = "";
    return (
      `<div id="header" role="banner">` +
      srBarHtml(opts.route) +
      `<div id="header-bottom-left">` +
      `<a href="/" id="header-img" class="default-header title">reddit</a>&nbsp;` +
      (pageName ? `<span class="hover pagename redditname"><a${subClass} href="${esc(opts.pageHref || "/")}">${esc(pageName)}</a></span>` : "") +
      (opts.tabmenu || "") +
      `</div>` +
      (id ? userbarLoggedIn(id) : userbarLoggedOut()) +
      `</div>`
    );
  }

  // Old reddit's search box lives at the TOP of the right sidebar (.side), not in
  // the header — a `.spacer` wrapping the #search form.
  function sideSearchHtml(route, query) {
    return `<div class="spacer">${searchFormHtml(route, query)}</div>`;
  }

  // ---------- search (testable) ----------------------------------------

  function searchJsonUrl(route, params) {
    const q = new URLSearchParams({ raw_json: "1", limit: "25" });
    q.set("q", params.q || "");
    q.set("sort", params.sort || "relevance");
    q.set("t", params.t || "all");
    if (route.sub && params.restrict_sr) q.set("restrict_sr", "1");
    if (params.after) { q.set("after", params.after); q.set("count", params.count || "25"); }
    else if (params.before) { q.set("before", params.before); q.set("count", params.count || "25"); }
    return location.origin + route.basePath + ".json?" + q.toString();
  }

  function searchHref(route, params, overrides) {
    const p = Object.assign({}, params, overrides);
    const q = new URLSearchParams();
    q.set("q", p.q || "");
    if (p.sort) q.set("sort", p.sort);
    if (p.t) q.set("t", p.t);
    if (route.sub && p.restrict_sr) q.set("restrict_sr", "1");
    if (p.after) { q.set("after", p.after); q.set("count", p.count); }
    else if (p.before) { q.set("before", p.before); q.set("count", p.count); }
    return route.basePath + "?" + q.toString();
  }

  const SEARCH_SORTS = ["relevance", "hot", "top", "new", "comments"];

  function searchSortMenuHtml(route, params) {
    const cur = params.sort || "relevance";
    const links = SEARCH_SORTS.map((s) => {
      const href = searchHref(route, params, { sort: s, after: null, before: null, count: null });
      return `<a href="${esc(href)}"${s === cur ? ' style="font-weight:bold;text-decoration:underline"' : ""}>${s}</a>`;
    }).join(' <span class="separator">&middot;</span> ');
    return `<div class="menuarea" style="padding:5px 10px;font-size:small">sorted by: ${links}</div>`;
  }

  function searchTimeMenuHtml(route, params) {
    const t = params.t || "all";
    const links = TIMES.map(([val, label]) => {
      const href = searchHref(route, params, { t: val, after: null, before: null, count: null });
      return `<a href="${esc(href)}"${val === t ? ' style="font-weight:bold;text-decoration:underline"' : ""}>${label}</a>`;
    }).join(' <span class="separator">&middot;</span> ');
    return `<div class="menuarea" style="padding:5px 10px;font-size:small">links from: ${links}</div>`;
  }

  function searchNavHtml(route, params, listing, count) {
    const parts = [];
    if (listing.before)
      parts.push(`<a href="${esc(searchHref(route, params, { before: listing.before, after: null, count }))}" rel="prev nofollow">&lsaquo; prev</a>`);
    if (listing.after)
      parts.push(`<a href="${esc(searchHref(route, params, { after: listing.after, before: null, count }))}" rel="next nofollow">next &rsaquo;</a>`);
    if (!parts.length) return "";
    return `<div class="nav-buttons"><span class="nextprev">view more: ${parts.join(" ")}</span></div>`;
  }

  function buildSearchPage(json, opts) {
    opts = opts || {};
    const route = opts.route || { scope: "search", sub: null, basePath: "/search" };
    const params = opts.params || {};
    const listing = (json && json.data) || {};
    const children = (listing.children || []).filter((c) => c.kind === "t3");
    const startRank = (opts.startCount || 0) + 1;
    const items = children
      .map((c, i) => buildItem(c.data, { rank: startRank + i, odd: i % 2 === 0, showSub: true, expandoButton: true, nowMs: opts.nowMs }))
      .join("");
    const count = (startRank - 1) + children.length;

    const pageName = route.sub ? "r/" + route.sub : "reddit.com";
    const pageHref = route.sub ? "/r/" + route.sub + "/" : "/";
    const tabmenu = `<ul class="tabmenu"><li class="selected"><a class="choice" href="${esc(searchHref(route, params, {}))}">search</a></li></ul>`;

    const inner =
      buildHeader({ tabmenu, pageName, pageHref, me: opts.me, route, query: params.q }) +
      `<div class="side" role="complementary"></div>` +
      `<a name="content"></a>` +
      `<div class="content" role="main">` +
      `<div class="searchpane raisedbox">${searchFormHtml(route, params.q)}</div>` +
      searchSortMenuHtml(route, params) +
      searchTimeMenuHtml(route, params) +
      `<div id="siteTable" class="sitetable linklisting search-result-listing">` +
      (items || `<div class="thing">No results.</div>`) +
      `</div>` +
      searchNavHtml(route, params, listing, count) +
      `</div>`;

    return { className: "search-page listing-page", inner };
  }

  // Hovering a search result peeks at the post: its picture, where a link post points,
  // and its text. The parts come from a t3's data (postPeekParts) or, logged in, from the
  // row's own hidden expando.
  function postPeekParts(d) {
    if (!d) return null;
    const g = d.is_gallery && d.gallery_data && d.gallery_data.items && d.gallery_data.items[0];
    const gm = g && d.media_metadata && d.media_metadata[g.media_id];
    const pv = d.preview && d.preview.images && d.preview.images[0] && d.preview.images[0].source;
    const x = d.crosspost_parent_list && d.crosspost_parent_list[0];
    const url = String(d.url || "");
    const own = /^https?:\/\/(www\.)?reddit\.com\//i.test(url) || /^https:\/\/(i|v)\.redd\.it\//i.test(url);
    return {
      img: d.orr_peek_img || (gm && gm.s && (gm.s.u || gm.s.gif)) || (pv && pv.url) || "",
      video: !!d.is_video,
      gallery: g ? d.gallery_data.items.length : 0,
      link: !d.is_self && /^https?:\/\//i.test(url) && !own ? url : "",
      html: d.selftext_html || (x && x.selftext_html) || "",
    };
  }
  function postPeekHtml(p) {
    if (!p) return '<div class="orr-peek-none">couldn\'t load this post</div>';
    let h = "";
    if (/^https:\/\//.test(p.img || ""))
      h += `<div class="orr-peek-media">${p.video ? '<span class="orr-peek-badge">&#9654; video</span>' : p.gallery > 1 ? `<span class="orr-peek-badge">${esc(p.gallery)} images</span>` : ""}<img src="${esc(p.img)}" alt=""></div>`;
    if (p.link) h += `<div class="orr-peek-link">${esc(p.link.replace(/^https?:\/\/(www\.)?/i, "").slice(0, 120))}</div>`;
    if (p.html) h += `<div class="orr-peek-text">${p.html}</div>`; // (a post body: already sanitised markup)
    return h || '<div class="orr-peek-none">no description</div>';
  }

  globalThis.ORR_REBUILD = {
    inlineImages, addDownloadButtons, nameKey, esc, formatAge, exactTime, thumbnailHtml, isImageUrl, postExpando, buildItem, tabmenuHtml, navButtonsHtml, timeMenuHtml, buildBody,
    bucketForDays, bucketForHours, daysSince, hoursSince, shareLinkFor, buildSharePanel, postType, foldReadSubtrees,
    formatNumber, scoreText, thumbZoomSrc, oldSubFromHtml, buildOldSidebar, buildSidebar, commentSortMenuHtml, suggestedSortOf, linkInfoHtml, pollHtml, editedHtml, durationText, childrenOf, buildMore, buildComment, buildCommentTree, buildCommentsBody,
    userTabmenuHtml, buildUserComment, buildUserPage, buildUserSidebar,
    meIdentity, userbarLoggedIn, userbarLoggedOut, srBarHtml, searchFormHtml, sideSearchHtml, buildHeader,
    searchJsonUrl, searchHref, buildSearchPage, buildWikiPage,
    parseHtmlDoc, dropInlineHandlers, cleanMd, isoToUtc, postFromShreddit, commentsFromHtml, htmlListingPath, profileCommentFromShreddit, htmlUserPath,
    packagedMp4, stickiesFromHtml, railFromHtml, buildRailSidebar, buildAgeGate, userHoverFromHtml, subHoverFromHtml, parseCount,
    voteState, midcolHtml, actionButtonsHtml, editorHtml, mdPreview, buildMessage, buildMessagesPage, messageTabmenuHtml, messagePostPath,
    commentBlock, linkifyEmails, canonicalThreadPath, searchPostsFromHtml, htmlSearchPath, postPeekParts, postPeekHtml,
    postFromOldThing, oldListingPath, expandCommentMedia, buildReadPage, buildSavedPage, capRecords, collapsedIds, wikiFromHtml,
    plainSearchTerms, fixBodyLinks, setPlainSearchTerms: (on) => { plainSearchTermsOn = on; }, ageGatedFromHtml,
  };

  // ---------- runtime driver -------------------------------------------

  const CSS_URL = api.runtime.getURL("vendor/oldreddit.bundled.css");
  const GUARD_ID = "orr-rebuild-guard"; // (no-google-prompt.js looks for it too)
  const CSS_ID = "orr-rebuild-css";
  const cache = new Map(); // jsonUrl -> { json, t }
  const CACHE_TTL = 60000;
  let active = false; // rebuild currently owns the page
  let wired = false;
  let mediaHref = null; // the picture page's own address (showMediaPage)
  let ownAddressFix = false; // replacing the address ourselves (dropChallenge): not a navigation for Reddit's router

  // New Reddit's own router is still loaded under the rebuilt page and listens for
  // navigations (Navigation API): on every page we navigate to in-page it fetched that
  // page again for itself, and on /message/… it could send you off to /login. While the
  // rebuilt page is up, navigations on reddit are ours — this listener is registered at
  // document_start, before Reddit's, so it can stop Reddit's from running. (A navigation
  // we don't handle then simply loads as a normal page.)
  try {
    if (typeof navigation !== "undefined" && navigation && navigation.addEventListener) {
      navigation.addEventListener("navigate", (e) => {
        if (ownAddressFix) { e.stopImmediatePropagation(); return; }
        // The picture page keeps its address: Reddit's page under it moves the address
        // to the post (history.replaceState) as it loads. (Links you click still go.)
        if (mediaHref && e.destination.sameDocument && !e.userInitiated && e.cancelable && e.destination.url !== mediaHref) {
          e.preventDefault();
          return;
        }
        if (!active || e.hashChange || e.downloadRequest || e.navigationType === "reload") return;
        let dest;
        try { dest = new URL(e.destination.url); } catch (err) { return; }
        if (dest.origin === location.origin) e.stopImmediatePropagation();
      });
    }
  } catch (e) { /* no Navigation API (older Firefox): nothing to stop */ }

  // Respect the OS "reduce motion" setting for our scrolling/animation.
  const REDUCED_MOTION = typeof window !== "undefined" && window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const SB = REDUCED_MOTION ? "auto" : "smooth";

  // Logged-in identity for the header (fetched once).
  let mePromise = null;
  let meCached; // undefined = not fetched, null = logged out, object = raw me.json
  let meSure = false; // Reddit said who you are (or that you're logged out) — not just refused for now

  function fetchMe() {
    if (mePromise) return mePromise;
    // (the old site's minute spent: don't spend a request on a refusal — ask when it's over)
    const out = oldSiteOut();
    mePromise = (out ? Promise.resolve(null) : redditFetch(location.origin + "/api/me.json"))
      // A hiccup (rate limit, server error, network) isn't "logged out": keep who we
      // knew you were rather than hiding every account button until the next page.
      .then((r) => {
        if (r && r.ok) { meSure = true; return r.json(); }
        if (out || (r && (r.status === 429 || r.status >= 500))) {
          if (!meCached) askMeAgain(); // not known yet: ask again when Reddit lets us
          return meCached || null;
        }
        if (r && (r.status === 401 || r.status === 403)) meSure = true; // (logged out: Reddit refuses its .json then)
        return null;
      })
      .then((j) => {
        meCached = j && (j.name || (j.data && j.data.name)) ? j : null;
        applyLoginState();
        return meCached;
      })
      .catch(() => {
        if (!meCached) meCached = null;
        return meCached;
      });
    return mePromise;
  }
  // Who you are wasn't known when the page was built (Reddit refused me.json for now): the page
  // shows logged out. Ask again once the old site's minute is over (a few times at most), and
  // put the account header and buttons back when it answers.
  let meRetryTimer = null, meRetries = 0;
  function askMeAgain() {
    if (meRetryTimer || meRetries >= 3) return;
    meRetries++;
    const s = rlState.api;
    const wait = Math.min(Math.max(s.resetAt - nowMsNow(), 5000), 70000) + 1000;
    meRetryTimer = setTimeout(() => {
      meRetryTimer = null;
      mePromise = null;
      fetchMe().then((me) => {
        if (!me || !active) return;
        patchHeader();
        applyLoginState(document);
      });
    }, wait);
  }

  // ---- What the add-on writes down as you read: kept only when you're logged in ----
  // Threads you opened (and their comment counts: "N new"), posts you opened, comments you
  // collapsed, recent subreddits, each subreddit's comment sort, subreddits' looks, the
  // over-18 answer. Logged in, these go in the add-on's own storage and are kept, as before.
  // Logged out they live only in the browser session's memory (storage.session), gone when
  // the browser closes: a user whose browser clears all history and data on exit found them
  // still there (2026-12-03) — a browser never clears an add-on's storage. Firefox gives
  // content scripts no storage.session, so it's reached through the background. Not sure
  // you're logged in (Reddit refusing me.json for now) counts as logged out.
  // One exception, if you opt in ("Keep read threads and subreddit visits while logged out", keepReadOn): the
  // threads and posts you open while logged out (READ_KEYS) are kept on disk too, under their
  // own names (KEPT: the "kept" place), so switching it off can move just those back into the
  // session's memory and leave what was written down while logged in where it is.
  // dataCache holds what a page reads: all of it together (act.local + act.kept + act.session).
  // (subVisits: when you last visited each subreddit — reading history like threadVisits, for
  // "since last visit" on top/controversial; seenPosts: posts you've seen in listings, for
  // "Hide posts you've seen" — see watchSeen)
  const ACT_KEYS = ["threadVisits", "visitedPosts", "subVisits", "seenPosts", "collapsedComments", "commentSorts", "recentSubs"];
  const READ_KEYS = ["threadVisits", "visitedPosts", "subVisits", "seenPosts"];
  const KEPT = { threadVisits: "keptThreadVisits", visitedPosts: "keptVisitedPosts", subVisits: "keptSubVisits", seenPosts: "keptSeenPosts" };
  const READ_NULLS = () => Object.fromEntries(READ_KEYS.map((k) => [k, null]));
  const act = { local: {}, kept: {}, session: {} };
  const sessionArea = {
    get: (keys) => Promise.resolve(api.runtime.sendMessage({ type: "orr-session", op: "get", keys }))
      .then((r) => (r && r.items) || {}).catch(() => ({})),
    set: (items) => Promise.resolve(api.runtime.sendMessage({ type: "orr-session", op: "set", items })).catch(() => {}),
    remove: (keys) => Promise.resolve(api.runtime.sendMessage({ type: "orr-session", op: "remove", keys })).catch(() => {}),
  };
  const keptArea = { // (storage.local, under the KEPT names)
    get: (o) => {
      const keys = Object.keys(o).filter((k) => KEPT[k]);
      return api.storage.local.get(Object.fromEntries(keys.map((k) => [KEPT[k], null])))
        .then((r) => Object.fromEntries(keys.map((k) => [k, r[KEPT[k]]])));
    },
    set: (items) => api.storage.local.set(Object.fromEntries(Object.keys(items).filter((k) => KEPT[k]).map((k) => [KEPT[k], items[k]]))),
    remove: (keys) => api.storage.local.remove(keys.filter((k) => KEPT[k]).map((k) => KEPT[k])),
  };
  function areaOf(name) { return name === "local" ? api.storage.local : name === "kept" ? keptArea : sessionArea; }
  function recordsView(key) {
    if (key !== "recentSubs") return Object.assign({}, act.local[key] || {}, act.kept[key] || {}, act.session[key] || {});
    const seen = new Set();
    return (act.session.recentSubs || []).concat(act.local.recentSubs || []).filter((s) => {
      const k = String(s || "").toLowerCase();
      if (!k || seen.has(k)) return false;
      seen.add(k);
      return true;
    }).slice(0, 12);
  }
  // Where a record goes now: decided once who you are is known (fetchMe), never before.
  async function recordsArea(key) {
    await fetchMe();
    if (myName()) return "local";
    return keepReadOn && READ_KEYS.includes(key) ? "kept" : "session";
  }
  let recordQueue = Promise.resolve(); // (writes one after another: each reads what's there first)
  // Write down one entry of a record map (or forget it: value undefined). It goes where
  // recordsArea says, and any copy in the other places goes. cap: entries kept (oldest go).
  function putRecord(key, id, value, cap) {
    putRecords(key, { [id]: value }, cap);
  }
  // A record entry's time (unix s): the entry itself, or its t. None: 0.
  function recordTime(v) {
    return typeof v === "number" ? v : v && typeof v === "object" && typeof v.t === "number" ? v.t : 0;
  }
  // Trim a record map to its `cap` newest entries, by each entry's own time. Not by the map's
  // order: Chromium's storage hands a map back with its keys sorted (Firefox keeps the order they
  // were written in), so the first keys there are the lowest ids (the oldest posts), not the
  // entries written longest ago. Entries without a time go first, in the order they come.
  function capRecords(m, cap) {
    const keys = Object.keys(m);
    if (keys.length <= cap) return;
    keys.map((k, i) => [k, recordTime(m[k]), i]).sort((a, b) => a[1] - b[1] || a[2] - b[2])
      .slice(0, keys.length - cap).forEach(([k]) => delete m[k]);
  }
  // Several entries of one record map at once: one read and one write of the map, not one each.
  function putRecords(key, entries, cap) {
    const ids = Object.keys(entries);
    if (!ids.length) return;
    const put = (m) => ids.forEach((id) => { delete m[id]; if (entries[id] !== undefined) m[id] = entries[id]; }); // (last: the newest)
    put(dataCache[key] || (dataCache[key] = {}));
    recordQueue = recordQueue.then(async () => {
      const here = await recordsArea(key);
      const cur = await areaOf(here).get({ [key]: null }).catch(() => ({}));
      const m = Object.assign({}, (cur && cur[key]) || {});
      put(m);
      if (cap) capRecords(m, cap);
      act[here][key] = m;
      await areaOf(here).set({ [key]: m });
      for (const there of ["local", "kept", "session"]) {
        const old = there !== here && act[there][key];
        if (!old || !ids.some((id) => Object.prototype.hasOwnProperty.call(old, id))) continue;
        // (what's stored there now, not this page's copy: another tab or the Options page may
        // have changed it since, e.g. "Clear read threads and subreddit visits")
        const c = await areaOf(there).get({ [key]: null }).catch(() => ({}));
        const o = Object.assign({}, (c && c[key]) || {});
        ids.forEach((id) => delete o[id]);
        act[there][key] = o;
        await areaOf(there).set({ [key]: o });
      }
    }).catch(() => {});
  }
  // Give threadVisits records their thread's address (p: see threadPathOf) where they have none:
  // paths is t3 → p. Only p is added: the record's time (t, what THREAD_VISITS_CAP goes by) and
  // count stay. A record that's gone, or has p already (opened again since), is left as it is.
  function addThreadPaths(paths) {
    const ids = Object.keys(paths);
    if (!ids.length) return;
    const put = (m) => ids.filter((id) => { const r = m[id]; return r && typeof r === "object" && !r.p && (r.p = paths[id]); }).length;
    put(dataCache.threadVisits || {});
    recordQueue = recordQueue.then(async () => {
      const here = await recordsArea("threadVisits");
      const cur = await areaOf(here).get({ threadVisits: null }).catch(() => ({}));
      const m = cur && cur.threadVisits;
      if (!m || !put(m)) return; // (nothing to add there)
      act[here].threadVisits = m;
      await areaOf(here).set({ threadVisits: m });
    }).catch(() => {});
  }
  function putRecentSub(sub) {
    const same = (s) => s && s.toLowerCase() === sub.toLowerCase();
    dataCache.recentSubs = [sub].concat((dataCache.recentSubs || []).filter((s) => !same(s))).slice(0, 12);
    recordQueue = recordQueue.then(async () => {
      const here = await recordsArea(), there = here === "local" ? "session" : "local";
      const cur = await areaOf(here).get({ recentSubs: null }).catch(() => ({}));
      const list = [sub].concat(((cur && cur.recentSubs) || []).filter((s) => !same(s))).slice(0, 12);
      act[here].recentSubs = list;
      await areaOf(here).set({ recentSubs: list });
      if ((act[there].recentSubs || []).some(same)) {
        act[there].recentSubs = act[there].recentSubs.filter((s) => !same(s));
        await areaOf(there).set({ recentSubs: act[there].recentSubs });
      }
    }).catch(() => {});
  }
  // Visits, as a stack: a visit to a subreddit or a thread lasts while you stay "above" it in
  // this tab's history — its sort tabs, links out of it and Back again — and ends when you go
  // back past where it started (or close the tab). Each history entry notes the visits it
  // belongs to, in history.state (which the browser keeps with the entry across Back/Forward,
  // reloads and other sites): kind → { id → when your previous visit ended (unix s, 0 = none) }.
  // Kinds: orrVisits (subreddits, see loadListing), orrThreads (threads, see markNewComments),
  // orrSeen (any listing, for "Hide posts you've seen": id → when this visit started, see loadListing).
  // Pages opened from an entry inherit its notes (visitState); a page without a note for its
  // subreddit/thread (typed, bookmarked, a new tab, a link from outside the visit) starts one.
  //
  // Reddit's router, still running under the page, replaces history.state with its own as
  // it follows along, dropping these notes. So this page keeps the current entry's notes
  // itself (entryVisits) and puts them back whenever they go missing (keepVisits). They're
  // read from the entry only when the page lands on it: a fresh load (bootState, taken
  // before Reddit's scripts run) or Back/Forward (the popstate event's own state).
  const VISIT_KINDS = ["orrVisits", "orrThreads", "orrSeen"];
  function pickVisits(state) {
    const out = {};
    if (state && typeof state === "object") {
      VISIT_KINDS.forEach((k) => { const v = state[k]; if (v && typeof v === "object") out[k] = Object.assign({}, v); });
    }
    return out;
  }
  const bootState = (() => { try { return history.state; } catch (e) { return null; } })();
  let entryVisits = pickVisits(bootState);
  function visitsOf(kind) {
    return entryVisits[kind] || {};
  }
  function inVisit(kind, id) {
    return Object.prototype.hasOwnProperty.call(visitsOf(kind), id);
  }
  // The state for a page opened from this one: it's still within the same visits.
  function visitState() {
    keepVisits(); // (this entry's notes too, for coming Back to it)
    return Object.keys(entryVisits).length ? pickVisits(entryVisits) : null;
  }
  // Put this entry's notes (back) on it — all of them, or (force false) only the kinds the
  // entry has lost. (Not a navigation for Reddit's router: see ownAddressFix.)
  function keepVisits(force) {
    let s = null;
    try { s = history.state; } catch (e) { /* none */ }
    s = s && typeof s === "object" ? s : null;
    if (!force && VISIT_KINDS.every((k) => !entryVisits[k] || (s && s[k] && typeof s[k] === "object"))) return;
    ownAddressFix = true;
    try { history.replaceState(Object.assign({}, s || {}, entryVisits), ""); } catch (e) {
      try { history.replaceState(pickVisits(entryVisits), ""); } catch (e2) { /* ignore */ } // (Reddit's state won't copy)
    }
    ownAddressFix = false;
  }
  function landedOnEntry(state) {
    entryVisits = pickVisits(state);
  }
  // Start a visit on this history entry (kept: the 100 newest of a kind).
  function startVisit(kind, id, since) {
    const v = Object.assign({}, visitsOf(kind));
    delete v[id];
    v[id] = since;
    const ids = Object.keys(v);
    if (ids.length > 100) ids.slice(0, ids.length - 100).forEach((k) => delete v[k]);
    entryVisits[kind] = v;
    keepVisits(true);
  }
  try {
    // Reddit's router replaced the entry's state: put the notes back right away (the 1s
    // check in watchNativeNavigation covers browsers without the Navigation API).
    if (typeof navigation !== "undefined" && navigation && navigation.addEventListener) {
      navigation.addEventListener("currententrychange", (e) => {
        if (ownAddressFix) return;
        if (e.navigationType === "replace") setTimeout(() => { if (active) keepVisits(false); }, 0);
        // a new entry: ours carry visitState(); one Reddit's router adds has no notes
        else if (e.navigationType === "push") landedOnEntry(history.state);
      });
    }
  } catch (e) { /* no Navigation API */ }
  window.addEventListener("pagehide", () => { if (active) keepVisits(false); }); // (leaving for another site, reload)
  function forgetRecords(key) {
    dataCache[key] = key === "recentSubs" ? [] : {};
    act.local[key] = act.session[key] = dataCache[key];
    ORR.setPrefs({ [key]: dataCache[key] });
    sessionArea.set({ [key]: dataCache[key] });
  }
  // The stored data, with this browser session's records (and its rate-limit cooldown, over-18
  // answer) in with them.
  let sessionAtStart = {};
  async function loadData() {
    const [d, s, kept] = await Promise.all([ORR.getData(), sessionArea.get(ACT_KEYS.concat(["rl429", "rl429site", "over18"])),
      keptArea.get(READ_NULLS()).catch(() => ({}))]);
    sessionAtStart = s || {};
    ACT_KEYS.forEach((k) => {
      act.local[k] = d[k];
      if (KEPT[k]) act.kept[k] = (kept && kept[k]) || {};
      act.session[k] = sessionAtStart[k] || (k === "recentSubs" ? [] : {});
      d[k] = recordsView(k);
    });
    return d;
  }
  // Once, after updating to 3.17.35: the records an earlier version wrote down while you were
  // logged out move off the disk into this browser session's memory — as soon as Reddit says
  // you're logged out (not merely refusing me.json for now). Logged in, they stay.
  const MOVE_RE = /^(threadVisits|visitedPosts|collapsedComments|commentSorts|recentSubs|over18|rl429|rl429site|orrSubThemeIdx|orrSubTheme:.+)$/;
  let recordsMoveDone = false;
  async function moveOldRecords() {
    if (recordsMoveDone) return;
    try {
      const flag = await api.storage.local.get({ orrRecordsMoved: false });
      if (flag.orrRecordsMoved) { recordsMoveDone = true; return; }
      await fetchMe();
      if (!meSure) return; // (ask again on a later page)
      recordsMoveDone = true;
      if (myName()) { await api.storage.local.set({ orrRecordsMoved: true }); return; }
      const all = await api.storage.local.get(null);
      const keys = Object.keys(all).filter((k) => MOVE_RE.test(k));
      if (keys.length) {
        // (opted in to keeping read threads while logged out: those go to the kept place instead)
        const toKept = keepReadOn ? keys.filter((k) => KEPT[k]) : [];
        const toSession = keys.filter((k) => !toKept.includes(k));
        const [now, keptNow] = await Promise.all([sessionArea.get(toSession), keptArea.get(Object.fromEntries(toKept.map((k) => [k, null])))]);
        const items = {}, keptItems = {};
        toSession.forEach((k) => {
          const a = all[k], b = now[k];
          if (k === "recentSubs") items[k] = (b || []).concat((a || []).filter((x) => !(b || []).includes(x))).slice(0, 12);
          else if (a && b && typeof a === "object" && !Array.isArray(a) && typeof b === "object") items[k] = Object.assign({}, a, b); // (this session's win)
          else items[k] = b !== undefined && b !== null ? b : a;
        });
        toKept.forEach((k) => { keptItems[k] = Object.assign({}, all[k] || {}, keptNow[k] || {}); });
        if (toSession.length) await sessionArea.set(items);
        if (toKept.length) await keptArea.set(keptItems);
        await api.storage.local.remove(keys);
        ACT_KEYS.forEach((k) => {
          if (k in items) { act.session[k] = items[k]; act.local[k] = k === "recentSubs" ? [] : {}; }
          if (k in keptItems) { act.kept[k] = keptItems[k]; act.local[k] = {}; }
        });
      }
      await api.storage.local.set({ orrRecordsMoved: true });
    } catch (e) { recordsMoveDone = false; }
  }

  // "Keep read threads and subreddit visits while logged out" was switched, or the Options page moved or cleared
  // the read-thread records ("Clear read threads and subreddit visits"): re-read all three places, so this page's
  // copy can't write old entries back. And whatever is on the wrong side of the switch moves
  // across: with it off, kept ones left on disk (one this page wrote while it was being switched
  // off, or from an imported settings file) go to the session's memory; with it on, the
  // session's go to the kept place. (Queued behind this page's own writes.)
  function rereadReadRecords() {
    recordQueue = recordQueue.then(async () => {
      const nulls = READ_NULLS();
      const [l, k, s] = await Promise.all([api.storage.local.get(nulls), keptArea.get(nulls), sessionArea.get(READ_KEYS)]);
      const [from, to] = keepReadOn ? [s, k] : [k, s];
      const moving = READ_KEYS.filter((x) => from[x] && Object.keys(from[x]).length);
      if (moving.length) {
        const items = {};
        moving.forEach((x) => { items[x] = to[x] = Object.assign({}, from[x], to[x] || {}); from[x] = null; });
        await areaOf(keepReadOn ? "kept" : "session").set(items);
        await areaOf(keepReadOn ? "session" : "kept").remove(moving);
      }
      READ_KEYS.forEach((x) => {
        act.local[x] = l[x] || {};
        act.kept[x] = k[x] || {};
        act.session[x] = s[x] || {};
        dataCache[x] = recordsView(x);
      });
    }).catch(() => {});
  }
  // (on a page's start: only when something is on the wrong side)
  function settleReadRecords() {
    const from = keepReadOn ? act.session : act.kept;
    if (READ_KEYS.some((x) => from[x] && Object.keys(from[x]).length)) rereadReadRecords();
  }

  // Re-render just the userbar once me.json resolves; idempotent.
  function patchHeader() {
    fetchMe().then((me) => {
      if (!active) return;
      const right = document.querySelector("#header-bottom-right");
      if (!right) return;
      const id = meIdentity(me);
      right.outerHTML = id ? userbarLoggedIn(id) : userbarLoggedOut();
      // "saved" in the top bar: logged in, your profile's saved tab (Reddit keeps those)
      if (id) document.querySelectorAll("#sr-header-area a[href='/saved/']").forEach((a) => a.setAttribute("href", "/user/" + encodeURIComponent(id.name) + "/saved/"));
    });
  }

  // --- Rate-limit handling: backoff + retry ----------------------------
  const MAX_RETRY = 8; // auto-retries before falling back to a manual "click to retry"
  const MIN_GAP = 900; // ms between consecutive auto page-loads (~1/sec — the safe zone)

  function isTransient(status) {
    // 429 = rate limit, any 5xx = server/gateway hiccup (502 Bad Gateway and
    // 504 Gateway Timeout are common on Reddit's edge under load), 0/null =
    // network error. NOT 4xx like 401/403/404: a 403 is a logged-out session or
    // a network-security block — retrying only makes it worse, so we surface it.
    return status === 429 || (typeof status === "number" && status >= 500 && status <= 599) || status == null || status === 0;
  }
  function jitter() {
    return Math.floor((typeof Math.random === "function" ? Math.random() : 0.5) * 800);
  }
  function backoffMs(attempt, retryAfterSec, capMs) {
    // Honor Retry-After when Reddit sends it, but cap it (a hostile value can't
    // freeze the UI) and add jitter so parallel stubs don't retry in lockstep.
    if (retryAfterSec && retryAfterSec > 0) return Math.min(retryAfterSec * 1000, capMs || 60000) + jitter();
    const base = Math.min(1500 * Math.pow(2, attempt - 1), 60000); // 1.5, 3, 6, 12, 24, 48, 60…
    return base + jitter();
  }
  function retryAfterOf(res) {
    try {
      const ra = res.headers.get("retry-after");
      if (ra) { const n = parseInt(ra, 10); if (n > 0) return n; } // (Reddit sends "0": then the reset says)
      const reset = res.headers.get("x-ratelimit-reset");
      if (reset) { const n = parseInt(reset, 10); if (!isNaN(n)) return n; }
    } catch (e) {
      /* headers not readable */
    }
    return 0;
  }

  // Reddit counts requests per minute on two sides, separately, and every answer says how many
  // are left (x-ratelimit-remaining / -reset, seen 2026-12-01): the OLD site — its API (.json,
  // /api/…) and old reddit's own pages (/r/a+b/) — allows 100 a minute; NEW Reddit's pages and
  // partials (a thread's page, /svc/shreddit/…) 225. Logged in, the add-on reads the old site,
  // and once its 100 were spent Reddit refused everything there (429) until the minute was over
  // while the new site still answered: an r/nyc thread fell back to new Reddit that way
  // (me.json, the thread's .json and the sub's old page all 429). So per side:
  //  - a cooldown after a 429 (calls spaced out, the gap growing on repeated 429s and dropped
  //    after a quiet spell) — a 429 from one side no longer slows the other;
  //  - what's left of the minute (left, until resetAt): automatic extras (loading more
  //    comments, a sub's old page / look, its about + rules) stop while a side is low
  //    (RL_RESERVE), keeping the rest for pages and clicks; once the old side is out
  //    (oldSiteOut), pages are built from new Reddit's HTML instead of .json (noJson), as
  //    they are logged out.
  const DEFAULT_FETCH_OPTS = { credentials: "include", headers: { Accept: "application/json" } };
  const RL_STEP = 4000;    // first gap after a 429
  const RL_CAP = 20000;    // never space calls more than this
  const RL_DECAY = 90000;  // no 429 for this long → drop back to full speed
  const RL_RESERVE = { api: 30, site: 50 }; // of each minute's requests, kept from automatic extras
  const RL_KEYS = { api: "rl429", site: "rl429site" }; // (storage: a cooldown survives a reload)
  const rlState = { api: rlSideState(), site: rlSideState() };
  function rlSideState() { return { gap: 0, nextAt: 0, last429: 0, left: null, resetAt: 0, spent: false }; }
  let rlLast429 = 0;       // the most recent 429 on either side (automatic loads pause after one)
  let rlOver = 0;          // …the one that's over: Reddit has said since that there's plenty left again
  function rlSideOf(url) {
    let p = "";
    try { p = new URL(url, location.origin).pathname; } catch (e) { return "api"; }
    return /\.json$|^\/api\/|^\/r\/[^/]+\+[^/]/.test(p) ? "api" : "site";
  }
  function noteRateLimit(retryAfterSec, side, spent) { // (spent: Reddit's answer said nothing is left)
    const sd = side || "api";
    const s = rlState[sd];
    const now = nowMsNow();
    s.spent = !!spent;
    s.last429 = rlLast429 = now;
    s.gap = Math.min(Math.max(s.gap ? s.gap * 2 : RL_STEP, (retryAfterSec || 0) * 1000), RL_CAP);
    s.nextAt = now + s.gap;
    s.left = 0; // (out until Reddit's minute is over; no hint → a minute)
    s.resetAt = now + Math.min(retryAfterSec > 0 ? retryAfterSec : 60, 600) * 1000;
    sessionArea.set({ [RL_KEYS[sd]]: { at: now, gap: s.gap, until: s.resetAt } }); // survive reloads (this browser session only)
  }
  function noteBudget(res, side) {
    let left, reset;
    try { left = parseFloat(res.headers.get("x-ratelimit-remaining")); reset = parseFloat(res.headers.get("x-ratelimit-reset")); } catch (e) { return null; }
    if (!isFinite(left) || !isFinite(reset)) return null;
    const s = rlState[side];
    s.left = left;
    s.resetAt = nowMsNow() + Math.min(Math.max(reset, 0), 600) * 1000;
    // Refused because it was all spent, and now refilled: no need to stay careful (calls spaced
    // up to 20 s apart, automatic loads waiting) for the rest of RL_DECAY.
    if (s.spent && left > RL_RESERVE[side]) {
      s.spent = false;
      s.gap = s.nextAt = 0;
      if (rlLast429 === s.last429) rlOver = rlLast429;
      sessionArea.remove([RL_KEYS[side]]);
    }
    return left;
  }
  function sideLeft(side) { const s = rlState[side]; return s.left != null && nowMsNow() < s.resetAt ? s.left : Infinity; }
  function sideLow(side) { return sideLeft(side) < RL_RESERVE[side]; }
  function waitText(sec) { return sec < 60 ? sec + " s" : Math.floor(sec / 60) + ":" + String(sec % 60).padStart(2, "0") + " min"; }
  function oldSiteOut() { return sideLeft("api") < 1; }
  function oldSiteLow() { return sideLow("api"); }
  async function rlWait(side) {
    const s = rlState[side];
    if (s.gap && nowMsNow() - s.last429 > RL_DECAY) { s.gap = 0; s.nextAt = 0; } // quiet → reset
    const now = nowMsNow();
    if (s.nextAt > now) await sleep(s.nextAt - now);
    if (s.gap) s.nextAt = nowMsNow() + s.gap; // reserve the next slot so calls stay spaced
  }
  async function redditFetch(url, opts) {
    const side = rlSideOf(url);
    await rlWait(side);
    const o = opts || DEFAULT_FETCH_OPTS;
    const res = await fetch(url, o);
    if (res) {
      const left = noteBudget(res, side);
      if (res.status === 429) noteRateLimit(retryAfterOf(res), side, left != null && left < 2); // (a page costs 2)
    }
    return res;
  }

  // --- Infinite scroll (RES "never-ending reddit") ---------------------
  let infiniteOn = false;
  let infState = null; // { fetchPage, after, count, loading, sentinel, observer, attempt, retryTimer, retryInterval }

  // The pages infinite scroll added, per page (scrollKey), so Back can put them back before
  // restoring where you were. Without them only the first page re-renders, a deep scroll
  // position no longer exists, and you land near the top with the post you came from gone.
  const infPages = new Map(); // scrollKey → { chunks: [itemsHtml…], after, count } (most recent last)
  const INF_PAGES_KEEP = 6;
  let historyNavKey = null; // the page a Back/Forward is re-rendering (set by popstate)
  function rememberInfPage(html, after, count) {
    const key = scrollKey();
    const rec = infPages.get(key) || { chunks: [] };
    infPages.delete(key);
    infPages.set(key, rec);
    if (html) rec.chunks.push(html);
    rec.after = after;
    rec.count = count;
    while (infPages.size > INF_PAGES_KEEP) infPages.delete(infPages.keys().next().value);
  }
  // On Back/Forward: put this page's extra pages back (skipping anything already shown)
  // and carry on from where infinite scroll had got to. A fresh visit starts over.
  function restoreInfPages(st) {
    const key = scrollKey();
    const restoring = historyNavKey === key;
    historyNavKey = null;
    const rec = infPages.get(key);
    if (!restoring || !rec) { infPages.delete(key); return; }
    const table = document.getElementById("siteTable");
    if (!table || !rec.chunks.length) return;
    const tmp = document.createElement("div");
    rec.chunks.forEach((h) => tmp.insertAdjacentHTML("beforeend", h));
    tmp.querySelectorAll(":scope > .thing[id]").forEach((t) => { if (document.getElementById(t.id)) t.remove(); });
    while (tmp.firstChild) table.appendChild(tmp.firstChild);
    enhanceNewItems(table);
    st.after = rec.after;
    st.count = rec.count;
    if (!st.after) { teardownInfinite(); showListEnd(); } // it had reached the end
  }

  function setInfMsg(st, text, isError) {
    if (!st || !st.sentinel) return;
    const m = st.sentinel.querySelector(".orr-loading");
    if (m) {
      m.textContent = text;
      m.classList.toggle("orr-error", !!isError);
    }
  }

  function teardownInfinite() {
    if (infState) {
      if (infState.observer) infState.observer.disconnect();
      if (infState.retryTimer) clearTimeout(infState.retryTimer);
      if (infState.retryInterval) clearInterval(infState.retryInterval);
      if (infState.sentinel && infState.sentinel.remove) infState.sentinel.remove();
    }
    infState = null;
  }

  // A listing that ran out says so below its last item: "no more posts" (2026-11-17,
  // r/SubredditDrama/top/: the day's top posts fit on one page, which then just stopped,
  // with no sign that nothing more was coming). With infinite scroll it takes the place of
  // "loading more…"; without, it sits above the last page's "view more: ‹ prev". Not on an
  // empty listing, which says old reddit's "there doesn't seem to be anything here".
  let listEndText = "";
  function showListEnd() {
    const st = document.getElementById("siteTable");
    if (!st || !st.parentNode || !listEndText || !st.querySelector(":scope > .thing[id^='thing_']")) return;
    let el = document.querySelector(".orr-list-end");
    if (!el) {
      el = document.createElement("div");
      el.className = "orr-list-end";
      st.parentNode.insertBefore(el, st.nextSibling);
    }
    el.textContent = listEndText;
  }

  // fetchPage(after, count) -> Promise<{ itemsHtml, after, addedCount }>
  // endText: what the bottom says once there's nothing more ("no more posts")
  function setupInfinite(fetchPage, after, count, endText) {
    listEndText = endText || "no more posts";
    if (!after) showListEnd();
    if (!infiniteOn || !after) { historyNavKey = null; return; }
    const st = document.getElementById("siteTable");
    if (!st || !st.parentNode) return;
    const nb = document.querySelector(".nav-buttons"); // manual pager gives way to auto-load
    if (nb) nb.style.display = "none";
    const sentinel = document.createElement("div");
    sentinel.className = "orr-inf-sentinel";
    sentinel.setAttribute("role", "status");
    sentinel.setAttribute("aria-live", "polite");
    sentinel.innerHTML = '<span class="orr-loading">loading more…</span>';
    st.parentNode.insertBefore(sentinel, st.nextSibling);
    infState = { fetchPage, after, count: count || 0, loading: false, sentinel, observer: null, attempt: 0, retryTimer: null, retryInterval: null };
    const st0 = infState;
    restoreInfPages(st0); // Back/Forward: the pages you'd scrolled through
    if (infState !== st0) return; // (they reached the end: nothing more to load)
    if (typeof IntersectionObserver === "undefined") return;
    const obs = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) loadMoreInfinite();
      },
      { rootMargin: INF_AHEAD + "px" }
    );
    obs.observe(sentinel);
    infState.observer = obs;
    scheduleFill(infState); // in case the first page didn't fill the viewport
  }

  // "loading more…", with a custom window's progress through its range (fetchPage's note)
  function infLoadingText(st) { return "loading more…" + (st.note ? " (" + st.note + ")" : ""); }

  function loadMoreInfinite() {
    const st = infState;
    if (!st || st.loading || st.retryTimer || !st.after) return;
    attemptInfinite(st);
  }

  async function attemptInfinite(st) {
    if (infState !== st || !st.after) return;
    st.loading = true;
    setInfMsg(st, infLoadingText(st), false);
    let res = null, status = null, retryAfter = 0;
    try {
      res = await st.fetchPage(st.after, st.count);
    } catch (e) {
      status = e && e.status != null ? e.status : 0;
      retryAfter = (e && e.retryAfter) || 0;
    }
    if (infState !== st) return; // navigated away
    if (res) {
      const table = document.getElementById("siteTable");
      if (table && res.itemsHtml) {
        const none = table.querySelector(":scope > #noresults"); // (the first page had nothing to show; a later one has)
        if (none) none.remove();
        table.insertAdjacentHTML("beforeend", res.itemsHtml);
        enhanceNewItems(table);
      }
      st.count += res.addedCount || 0;
      st.after = res.after || null;
      st.note = res.note || "";
      rememberInfPage(res.itemsHtml, st.after, st.count);
      st.attempt = 0;
      st.loading = false;
      if (!st.after) {
        teardownInfinite(); // no more pages → remove the sentinel
        showListEnd();
        return;
      }
      setInfMsg(st, infLoadingText(st), false);
      scheduleFill(st); // keep filling if the sentinel is still on screen
      return;
    }
    // error → retry with backoff on transient failures
    st.loading = false;
    if (isTransient(status)) {
      st.attempt = (st.attempt || 0) + 1;
      if (st.attempt > MAX_RETRY) {
        setInfMsg(st, "⚠ Reddit keeps rate-limiting — scroll up then back down to retry.", true);
        st.attempt = 0;
        return;
      }
      const ms = backoffMs(st.attempt, retryAfter);
      let remain = Math.ceil(ms / 1000);
      const tick = () => setInfMsg(st, "rate-limited — retrying in " + remain + "s… (try " + st.attempt + "/" + MAX_RETRY + ")", true);
      tick();
      st.retryInterval = setInterval(() => { remain -= 1; if (remain <= 0) clearInterval(st.retryInterval); else tick(); }, 1000);
      st.retryTimer = setTimeout(() => {
        if (st.retryInterval) clearInterval(st.retryInterval);
        st.retryTimer = null;
        attemptInfinite(st);
      }, ms);
    } else {
      setInfMsg(st, "⚠ couldn't load more (error " + status + ")", true);
    }
  }

  // How far below the screen the next page starts loading. The observer and scheduleFill
  // must use the same distance: the observer only fires when the sentinel crosses it, so
  // with scheduleFill stopping at 200 px and the observer at 800, a sentinel left between
  // the two (after a page that added few posts — a custom window's, mostly cut away) never
  // loaded again, even when scrolled to: it was "in view" for the observer all along.
  const INF_AHEAD = 800;
  // If the sentinel is still near the viewport (short page), auto-load the next
  // page after a small gap so the feed fills — but never in a tight burst.
  function scheduleFill(st) {
    if (!st || !st.sentinel) return;
    setTimeout(() => {
      if (infState !== st || st.loading || st.retryTimer || !st.after) return;
      let r;
      try { r = st.sentinel.getBoundingClientRect(); } catch (e) { return; }
      if (r.top < (window.innerHeight || 800) + INF_AHEAD) attemptInfinite(st);
    }, MIN_GAP);
  }

  // ==================== RES-style enhancements ==========================

  let nightModeOn = true;
  // A subreddit's own old-reddit look shown now: { key, name, css, header } (see syncSubTheme)
  let subTheme = null;
  let subStyleOn = true; // Options → "Subreddit styles" (old reddit's "allow subreddits to show me custom themes")
  // issue #6 toggles (set from prefs in start())
  let autoplayOn = false, hideReadOn = false, hideSeenOn = false, autoCollapseBotsOn = false, nightAutoOn = false;
  let plainSearchTermsOn = true; // "Remove Reddit's added search links" (plainSearchTerms)
  let foldReadCommentsOn = false, trackRecentSubsOn = true, keepReadOn = false;
  let dataCache = { filters: { subreddits: [], users: [], domains: [], keywords: [], flairs: [] }, userTags: {}, threadVisits: {} };
  const enhanceCache = new Map();

  // Compact / high-contrast / dyslexia-font are html-level classes (persist across
  // body replacement). CSS for each lives in ENHANCE_CSS.
  function applyBodyFlags(p) {
    const el = document.documentElement;
    if (!el) return;
    el.classList.toggle("orr-compact", p.compactView === true);
    el.classList.toggle("orr-contrast", p.highContrast === true);
    el.classList.toggle("orr-dyslexic", p.dyslexiaFont === true);
    el.classList.toggle("orr-fixedthumbs", p.fixedThumbnails === true);
    subStyleOn = p.subredditStyle !== false;
    syncSubTheme(); // (high contrast or the "Subreddit styles" switch may have changed)
  }
  // Content-width / font-size sliders: drive CSS custom properties on <html>.
  function applyLayoutVars(ui) {
    const el = document.documentElement;
    if (!el) return;
    ui = ui || {};
    const w = parseInt(ui.contentWidth, 10);
    const fs = parseInt(ui.fontSize, 10);
    const customFont = fs > 0 && fs !== 100;
    el.style.setProperty("--orr-content-width", w > 0 ? w + "px" : "");
    el.style.setProperty("--orr-font-scale", customFont ? String(fs / 100) : "");
    el.classList.toggle("orr-custom-width", w > 0);
    el.classList.toggle("orr-custom-font", customFont);
    // phones / tablets keep fit-to-width (no zoom-in minimum width)
    el.classList.toggle("orr-touch-ua", typeof navigator !== "undefined" && /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || ""));
  }
  // Auto night mode on a simple local-time schedule (dark 8pm–7am).
  function applyNightSchedule() {
    if (!nightAutoOn) return;
    const h = new Date().getHours();
    nightModeOn = h >= 20 || h < 7;
  }

  // No per-subreddit custom CSS: those stylesheets were written against old
  // Reddit's exact DOM and broke our rebuild (e.g. r/todayilearned), so every page
  // uses the standard old-reddit style.

  const ENHANCE_CSS = `
.usertext-body .md img, .usertext-body .md video { max-width:100%; height:auto; }
.orr-locked { color:#888; }
/* a post's (domain): old reddit's look for its link there, which is plain text here (a long one is cut, hover shows it all) */
.domain > span { display:inline-block; overflow:hidden; white-space:nowrap; text-overflow:ellipsis; vertical-align:middle; max-width:19em; }
.domain > span:hover { max-width:none; }
.orr-poll { margin:6px 0 4px; max-width:500px; font-size:small; }
.orr-poll-title { font-weight:bold; color:#555; margin-bottom:3px; }
.orr-poll-options { list-style:none; margin:0; padding:0; }
.orr-poll-option { position:relative; margin:2px 0; padding:3px 6px; border:1px solid #d6d6d6; border-radius:3px; background:#fafafa; overflow:hidden; }
.orr-poll-bar { position:absolute; left:0; top:0; bottom:0; background:#cee3f8; }
.orr-poll-text, .orr-poll-count, .orr-poll-you { position:relative; }
.orr-poll-count { float:right; color:#555; }
.orr-poll-mine { border-color:#5f99cf; }
.orr-poll-you { color:#369; font-size:x-small; }
.orr-poll-meta { color:#888; margin-top:3px; }
.orr-wiki-revised { color:#888; font-size:x-small; margin-top:2em; }
/* Reddit's scripts add Google's reCAPTCHA badge for logged-out visitors; on the rebuilt page it just covers our corner buttons */
html.orr-rebuilt .grecaptcha-badge { visibility:hidden !important; }
/* …and Google's "Sign in to Reddit with Google" prompt (One Tap): never on old reddit, and
   it covers the page's corner. The native-CSS observer removes it (isGoogleOneTap); this keeps it from flashing up. */
html.orr-rebuilt #credential_picker_container, html.orr-rebuilt #credential_picker_iframe { display:none !important; }
.thing.comment.collapsed > .child, .thing.comment.collapsed > .entry .usertext-body,
.thing.comment.collapsed > .entry .flat-list.buttons { display:none !important; }
.thing.comment.collapsed > .entry .tagline { opacity:.75; }
a.expand { color:#888; text-decoration:none; font-family:monospace; cursor:pointer; margin-right:2px; }
/* "(N children)" only on a collapsed comment, like old reddit (its CSS keys off a .noncollapsed class we don't use) */
.thing.comment:not(.collapsed) > .entry .numchildren { display:none; }
/* the thread line under the pointer: click it to collapse that comment (issue #33) */
#orr-tline { position:fixed; z-index:40; width:3px; margin-left:-1px; border-radius:2px; background:#5f99cf; opacity:.6; pointer-events:none; display:none; }
html.orr-tline-hot .commentarea { cursor:pointer; }
.thing.orr-kb-sel > .entry { outline:2px solid #ff4500; outline-offset:1px; }
.thing.orr-filtered { display:none !important; }
#siteTable.orr-reveal-filtered .thing.orr-filtered { display:block !important; opacity:.5; outline:1px dashed #c33; }
#orr-filtered-bar { margin:0 5px 6px; padding:4px 8px; font-size:12px; color:#555; background:#f6f6f6; border:1px solid #e0e0e0; border-radius:3px; }
#orr-filtered-bar a.orr-filtered-toggle { color:#369; font-weight:bold; cursor:pointer; }
/* Old-reddit's archived sprite dropped the image expando icon, so image/gallery
   posts rendered an invisible (icon-less) expando box. Restore a visible icon. */
/* expando buttons: today's old reddit (its expando.css + sprite), image posts use its video button as it does */
html .expando-button {float:left;height:23px;width:23px;margin:2px 5px 2px 0;background:transparent none no-repeat scroll center center;cursor:pointer}
html .expando-button.expanded.video, html .expando-button.expanded.image, html .expando-button.expanded.selftext, html .expando-button.expanded.crosspost {background-image:url(https://www.redditstatic.com/sprite-expando.69EqpDZz3HM.png);background-position:0px -433px;background-repeat:no-repeat}
html .expando-button.expanded.video:hover, html .expando-button.expanded.image:hover, html .expando-button.expanded.selftext:hover, html .expando-button.expanded.crosspost:hover {background-image:url(https://www.redditstatic.com/sprite-expando.69EqpDZz3HM.png);background-position:0px -404px;background-repeat:no-repeat}
html .expando-button.collapsed.selftext {background-image:url(https://www.redditstatic.com/sprite-expando.69EqpDZz3HM.png);background-position:0px -549px;background-repeat:no-repeat}
html .expando-button.collapsed.selftext:hover {background-image:url(https://www.redditstatic.com/sprite-expando.69EqpDZz3HM.png);background-position:0px -520px;background-repeat:no-repeat}
html .expando-button.collapsed.video, html .expando-button.collapsed.image {background-image:url(https://www.redditstatic.com/sprite-expando.69EqpDZz3HM.png);background-position:0px -491px;background-repeat:no-repeat}
html .expando-button.collapsed.video:hover, html .expando-button.collapsed.image:hover {background-image:url(https://www.redditstatic.com/sprite-expando.69EqpDZz3HM.png);background-position:0px -462px;background-repeat:no-repeat}
html .expando-button.collapsed.crosspost {background-image:url(https://www.redditstatic.com/sprite-expando.69EqpDZz3HM.png);background-position:-26px -578px;background-repeat:no-repeat}
html .expando-button.collapsed.crosspost:hover {background-image:url(https://www.redditstatic.com/sprite-expando.69EqpDZz3HM.png);background-position:0px -578px;background-repeat:no-repeat}
@media only screen and (min-resolution:2dppx),only screen and (-webkit-min-device-pixel-ratio:2) {
  html .expando-button {background-size:100%}
  html .expando-button.expanded.video, html .expando-button.expanded.image, html .expando-button.expanded.selftext, html .expando-button.expanded.crosspost {background-image:url(https://www.redditstatic.com/sprite-expando.69EqpDZz3HM.png);background-position:0px -26px;background-repeat:no-repeat;background-size:23px 302px}
  html .expando-button.expanded.video:hover, html .expando-button.expanded.image:hover, html .expando-button.expanded.selftext:hover, html .expando-button.expanded.crosspost:hover {background-image:url(https://www.redditstatic.com/sprite-expando.69EqpDZz3HM.png);background-position:0px 0px;background-repeat:no-repeat;background-size:23px 302px}
  html .expando-button.collapsed.selftext {background-image:url(https://www.redditstatic.com/sprite-expando.69EqpDZz3HM.png);background-position:0px -130px;background-repeat:no-repeat;background-size:23px 302px}
  html .expando-button.collapsed.selftext:hover {background-image:url(https://www.redditstatic.com/sprite-expando.69EqpDZz3HM.png);background-position:0px -104px;background-repeat:no-repeat;background-size:23px 302px}
  html .expando-button.collapsed.video, html .expando-button.collapsed.image {background-image:url(https://www.redditstatic.com/sprite-expando.69EqpDZz3HM.png);background-position:0px -78px;background-repeat:no-repeat;background-size:23px 302px}
  html .expando-button.collapsed.video:hover, html .expando-button.collapsed.image:hover {background-image:url(https://www.redditstatic.com/sprite-expando.69EqpDZz3HM.png);background-position:0px -52px;background-repeat:no-repeat;background-size:23px 302px}
  html .expando-button.collapsed.crosspost {background-image:url(https://www.redditstatic.com/sprite-expando.69EqpDZz3HM.png);background-position:0px -179px;background-repeat:no-repeat;background-size:23px 302px}
  html .expando-button.collapsed.crosspost:hover {background-image:url(https://www.redditstatic.com/sprite-expando.69EqpDZz3HM.png);background-position:0px -156px;background-repeat:no-repeat;background-size:23px 302px}
}
#orr-top { position:fixed; right:16px; bottom:16px; z-index:2147483000; background:#5f99cf; color:#fff;
  border:1px solid #336699; border-radius:3px; padding:6px 10px; font:12px verdana, arial, helvetica, sans-serif; cursor:pointer; display:none; }
#orr-top.show { display:block; }
#orr-mute-all { position:fixed; top:16px; right:16px; z-index:2147483000; background:rgba(0,0,0,.55); color:#fff;
  border:none; border-radius:4px; padding:4px 9px; font-size:18px; line-height:1.5; cursor:pointer; display:none; }
#orr-mute-all:hover { background:rgba(0,0,0,.82); }
#orr-mute-all.show { display:block; }
.orr-usertag { display:inline-block; padding:0 4px; margin:0 2px; border-radius:3px; font-size:10px; line-height:normal; color:#fff; vertical-align:baseline; }
/* quick filter/tag actions next to a tagline's author / "to r/sub" link (styled like "locked") */
a.orr-qa { margin-left:5px; color:#999; text-decoration:none; white-space:nowrap; cursor:pointer; display:none; }
/* only while the pointer is on that tagline (or a link in it has keyboard focus): hidden, they
   take no room, so the tagline reads exactly like old reddit's — no blank gaps after names */
.tagline:hover a.orr-qa, .tagline:focus-within a.orr-qa { display:inline; }
@media (hover: none) { a.orr-qa { display:inline; } }
a.orr-qa:hover { color:#555; }
a.orr-qa[data-qa="filter"]:hover { color:#d93025; }
a.orr-qa svg { width:11px; height:11px; vertical-align:-2px; }
#orr-toast { position:fixed; left:50%; bottom:24px; transform:translateX(-50%); z-index:2147483000; max-width:90vw;
  padding:8px 14px; border-radius:4px; background:#333; color:#fff; font:13px verdana,arial,sans-serif; box-shadow:0 2px 10px rgba(0,0,0,.3); }
#orr-toast a { color:#8cf; font-weight:bold; margin-left:10px; cursor:pointer; }
/* an interactive Reddit app put back in its post (mountApps). Reddit's sizing rule for it reads
   --devvit2-surface-height, which Reddit's own stylesheet sets (not on the rebuilt page) */
.expando-container.orr-app { max-width:720px; }
.orr-app devvit2-surface { display:block; --devvit2-surface-height:var(--devvit2-surface-height-post-style, 512px); }
.expando-container.orr-app-note[hidden] { display:none !important; }
/* an app started before its preview is opened (startAppAhead): running at its own size, unseen, and
   out of the page's layout (fixed: it can't make the page longer) */
.expando.orr-app-ahead { display:block !important; position:fixed; top:0; left:0; width:var(--orr-app-w,720px); margin:0;
  visibility:hidden; opacity:0; pointer-events:none; z-index:-1; }
/* "n" searching a folded read branch for new replies */
.thing.comment.orr-searching > .entry > .tagline:after { content:" \\2014  searching for new replies\\2026"; color:#888; font-style:italic; }
#orr-hovercard { position:fixed; z-index:2147483000; max-width:320px; background:#fff; color:#000; border:1px solid #5f99cf;
  border-radius:3px; padding:8px; font:11px verdana, arial, helvetica, sans-serif; box-shadow:0 2px 10px rgba(0,0,0,.35); line-height:1.5; }
#orr-hovercard .orr-tagbtn, #orr-hovercard .orr-favbtn, #orr-hovercard .orr-filterbtn, #orr-hovercard .orr-defsortbtn { color:#369; cursor:pointer; text-decoration:underline; }
#orr-hovercard .orr-defsort-on { color:#888; }
.thing.comment.orr-new > .entry > .tagline:after { content:" \\2022 new"; color:#ff4500; font-weight:bold; }
/* issue #16: "N new" badge on visited posts, + grey read comments when folding */
.entry .buttons li.orr-newcount-li a.orr-newcount { color:#ff4500; font-weight:bold; } /* outranks old reddit's grey .entry .buttons li a */
/* The comment sort bar ("sorted by: best · top · … | collapse all") keeps to one row. Old
   reddit's 310px right margin keeps it off a sidebar the comments run under, but it stays
   clear of that by itself (overflow:hidden); under a subreddit style that already ends the
   comments short of the sidebar (r/LosAngeles) the margin took that room twice, and zoomed
   in, "collapse all" wrapped onto a second line. fitSortBar shrinks it where even the full
   width is too narrow. */
html .commentarea > .menuarea { margin-right:0; }
.commentarea.orr-foldread .thing.comment:not(.orr-new) > .entry > .tagline,
.commentarea.orr-foldread .thing.comment:not(.orr-new) > .entry > .usertext-body { opacity:.55; }
/* clamp read comments to a few lines; click a long one to expand it (RES-style, saves space) */
.commentarea.orr-foldread .thing.comment:not(.orr-new):not(.orr-read-open) > .entry > .usertext-body { max-height:4.2em; overflow:hidden; }
.commentarea.orr-foldread .thing.comment.orr-clamped:not(.orr-read-open) > .entry > .usertext-body { cursor:pointer; position:relative; }
.commentarea.orr-foldread .thing.comment.orr-clamped:not(.orr-read-open) > .entry > .usertext-body:after {
  content:"… click to expand"; position:absolute; left:0; right:0; bottom:0; padding:1.4em 2px 0 0; text-align:right; font-size:11px;
  color:#369; background:linear-gradient(rgba(255,255,255,0), #fff 65%); pointer-events:none; }
.orr-gimg { display:none; max-width:100%; height:auto; }
.orr-gimg.active { display:block; }
.orr-gnav-bar { margin:4px 0; font-size:12px; }
.orr-gcaption { margin:5px 0 2px; font-size:13px; line-height:1.4; max-width:60em; white-space:pre-line; overflow-wrap:anywhere; }
.orr-gcaption:empty, #orr-lightbox #orr-lb-caption:empty { display:none; }
.orr-gcaption-link { margin-left:2px; }
a.orr-gnav { color:#369; text-decoration:none; margin:0 6px; cursor:pointer; }
.orr-inline-img { margin:4px 0; display:inline-block; overflow:hidden; resize:both; max-width:100%; line-height:0; border:1px solid #ccc; }
.orr-inline-img img { width:100%; height:100%; object-fit:contain; display:block; }
/* embeds + direct video */
.orr-embed { width:640px; max-width:100%; height:360px; border:0; display:block; background:#000; }
.orr-embed-gate { width:640px; max-width:100%; padding:10px 12px; border:1px solid #ccc; background:#f7f7f8; font-size:12px; line-height:1.5; }
html.orr-night .orr-embed-gate { background:#272729; border-color:#343536; color:#d7dadc; }
.orr-embed-gate p { margin:0 0 6px; }
.orr-embed-gate .orr-embed-allow { font-size:11px; padding:3px 8px; margin-right:8px; }
.orr-embed-gate a { color:#369; }
.orr-oembed { max-width:550px; overflow:hidden; }
.orr-oembed img, .orr-oembed video { max-width:100%; height:auto; display:block; }
.orr-oembed-quote { border:1px solid #ccc; border-left:3px solid #5f99cf; border-radius:3px; padding:8px 12px; background:#fff; font-size:13px; line-height:1.5; }
html.orr-night .orr-oembed-quote { background:#1a1a1b; border-color:#343536; color:#d7dadc; }
.orr-oembed-author { font-weight:bold; margin-bottom:4px; }
.orr-oembed-text { white-space:pre-wrap; word-wrap:break-word; }
.orr-oembed-link { display:inline-block; margin-top:6px; color:#369; font-size:11px; }
/* a Bluesky / Twitter/X post (renderSocialPost) */
.orr-social { border:1px solid #ccc; border-radius:6px; padding:10px 12px; background:#fff; color:#222; font:13px/1.45 verdana,arial,sans-serif; }
.orr-social-quoted { margin-top:8px; padding:8px 10px; font-size:12px; }
.orr-social-head { display:flex; align-items:center; gap:5px; min-width:0; margin-bottom:5px; white-space:nowrap; }
.orr-social-who { display:flex; align-items:center; gap:6px; min-width:0; overflow:hidden; color:inherit; text-decoration:none; }
.orr-social-who:hover .orr-social-name { text-decoration:underline; }
.orr-oembed .orr-social-avatar { width:32px; height:32px; border-radius:50%; flex:none; display:block; object-fit:cover; }
.orr-social-quoted .orr-social-avatar { width:20px !important; height:20px !important; }
.orr-social-name { font-weight:bold; overflow:hidden; text-overflow:ellipsis; }
.orr-social-handle, .orr-social-dot, .orr-social-time, .orr-social-count, .orr-social-carddomain, .orr-social-gone { color:#777; }
.orr-social-handle { overflow:hidden; text-overflow:ellipsis; }
.orr-social-time { flex:none; text-decoration:none; }
.orr-social-time:hover { text-decoration:underline; }
.orr-social-text { white-space:pre-wrap; word-wrap:break-word; }
.orr-social-text a { color:#369; }
.orr-social-media { position:relative; display:grid; gap:3px; margin-top:8px; border-radius:6px; overflow:hidden; }
.orr-social-media.orr-social-n2, .orr-social-media.orr-social-n3, .orr-social-media.orr-social-n4 { grid-template-columns:1fr 1fr; }
.orr-oembed .orr-social-img { width:100%; height:auto; max-height:500px; object-fit:contain; background:#000; cursor:zoom-in; }
.orr-social-n2 .orr-social-img, .orr-social-n3 .orr-social-img, .orr-social-n4 .orr-social-img { height:180px !important; object-fit:cover; }
.orr-social-n3 .orr-social-img:first-child { grid-row:span 2; height:363px !important; }
.orr-social-media video { width:100%; max-height:500px; background:#000; }
.orr-social-videolink { position:relative; display:block; }
.orr-social-poster { width:100%; max-height:400px; object-fit:cover; }
.orr-social-play { position:absolute; left:50%; top:50%; transform:translate(-50%,-50%); background:rgba(0,0,0,.7); color:#fff; padding:6px 12px; border-radius:4px; white-space:nowrap; }
.orr-social-videolink:hover .orr-social-play { background:#0085ff; }
.orr-social-nsfw img, .orr-social-nsfw video { filter:blur(28px); }
.orr-social-reveal { position:absolute; inset:0; width:100%; border:0; background:rgba(0,0,0,.25); color:#fff; font:bold 12px verdana,arial,sans-serif; cursor:pointer; }
.orr-social-card { display:flex; margin-top:8px; border:1px solid #ddd; border-radius:6px; overflow:hidden; color:inherit; text-decoration:none; }
.orr-social-card:hover { background:#f6f7f8; }
.orr-oembed .orr-social-cardimg { width:110px; height:auto; min-height:70px; flex:none; object-fit:cover; }
.orr-social-cardbody { display:flex; flex-direction:column; gap:2px; padding:6px 10px; min-width:0; }
.orr-social-cardtitle { font-weight:bold; }
.orr-social-carddesc { color:#555; font-size:12px; overflow:hidden; display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; }
.orr-social-carddomain { font-size:11px; }
.orr-social-foot { display:flex; flex-wrap:wrap; align-items:baseline; gap:12px; margin-top:8px; font-size:11px; }
.orr-social-foot .orr-oembed-link { margin:0 0 0 auto; }
html.orr-night .orr-social { background:#1a1a1b; border-color:#343536; color:#d7dadc; }
html.orr-night .orr-social-card { border-color:#343536; }
html.orr-night .orr-social-card:hover { background:#272729; }
html.orr-night .orr-social-carddesc { color:#a8aaab; }
html.orr-night .orr-social-handle, html.orr-night .orr-social-dot, html.orr-night .orr-social-time, html.orr-night .orr-social-count, html.orr-night .orr-social-carddomain { color:#818384; }
html.orr-night .orr-social-text a { color:#4fbcff; }
.orr-directvideo { max-width:100%; height:auto; display:block; background:#000; }
/* reddit video wrapper (dash.js gives it a real audio track, so native
   volume/mute controls work — no custom mute button needed) */
.orr-video-wrap { position:relative; display:inline-block; line-height:0; max-width:100%; }
.orr-video-wrap video { max-width:100%; }
/* the video player's own control bar (addVideoControls), over the bottom of the video */
.orr-vbar { position:absolute; left:0; right:0; bottom:0; z-index:5; display:flex; align-items:center; gap:2px;
  padding:22px 6px 4px; background:linear-gradient(rgba(0,0,0,0), rgba(0,0,0,.72)); color:#fff;
  font:11px/1.2 verdana,arial,sans-serif; opacity:0; transition:opacity .2s; user-select:none; }
.orr-vhas:hover .orr-vbar, .orr-vhas:has(:focus-visible) .orr-vbar, .orr-vhas.orr-vpaused .orr-vbar, .orr-vhas.orr-vshow .orr-vbar { opacity:1; }
.orr-vhas.orr-vidle:not(.orr-vpaused):not(.orr-vshow) .orr-vbar { opacity:0; }
.orr-vhas.orr-vidle:not(.orr-vpaused):not(.orr-vshow) { cursor:none; }
.orr-vbar button { flex:none; background:none; border:0; color:#fff; height:28px; min-width:28px; padding:0 4px; margin:0;
  display:inline-flex; align-items:center; justify-content:center; border-radius:3px; cursor:pointer; font:bold 11px verdana,arial,sans-serif; }
.orr-vbar button:hover, .orr-vbar button:focus-visible { background:rgba(255,255,255,.2); outline:none; }
.orr-vbar svg { width:18px; height:18px; fill:currentColor; display:block; }
.orr-vbar .orr-vloop.on { color:#ff4500; }
.orr-vtime { flex:0 1 auto; min-width:0; overflow:hidden; white-space:nowrap; padding:0 5px; font-variant-numeric:tabular-nums; }
.orr-vslider { position:relative; display:flex; align-items:center; height:18px; cursor:pointer; outline:none; touch-action:none; }
.orr-vseek { flex:1 1 auto; min-width:50px; margin:0 6px; }
.orr-vtrack { position:relative; flex:1; height:4px; background:rgba(255,255,255,.3); border-radius:2px; transition:height .1s; }
.orr-vslider:hover .orr-vtrack, .orr-vslider.drag .orr-vtrack, .orr-vslider:focus-visible .orr-vtrack { height:6px; }
.orr-vbuf, .orr-vplayed { position:absolute; left:0; top:0; bottom:0; width:0; border-radius:2px; }
.orr-vbuf { background:rgba(255,255,255,.4); }
.orr-vplayed { background:#ff4500; }
.orr-vknob { position:absolute; top:50%; left:0; width:12px; height:12px; margin:-6px 0 0 -6px; border-radius:50%; background:#fff; transform:scale(0); transition:transform .1s; }
.orr-vslider:hover .orr-vknob, .orr-vslider.drag .orr-vknob, .orr-vslider:focus-visible .orr-vknob { transform:scale(1); }
.orr-vtip { position:absolute; bottom:20px; left:0; transform:translateX(-50%); background:rgba(0,0,0,.85); color:#fff; padding:2px 5px; border-radius:3px; white-space:nowrap; pointer-events:none; display:none; }
.orr-vseek:hover .orr-vtip { display:block; }
.orr-vvol { display:flex; align-items:center; flex:none; }
.orr-vvol .orr-vslider { width:0; overflow:hidden; transition:width .15s, margin .15s; }
.orr-vvol:hover .orr-vslider, .orr-vvol:focus-within .orr-vslider, .orr-vvol .orr-vslider.drag { width:60px; margin:0 6px 0 2px; overflow:visible; }
.orr-vvol .orr-vplayed { background:#fff; }
.orr-vspeedwrap { position:relative; flex:none; }
.orr-vmenu { position:absolute; bottom:32px; right:0; display:none; padding:4px 0; background:rgba(28,28,28,.95); border-radius:4px; box-shadow:0 2px 8px rgba(0,0,0,.5); }
.orr-vmenu.open { display:block; }
.orr-vbar .orr-vmenu button { display:block; width:100%; height:auto; padding:4px 16px; text-align:right; border-radius:0; font-weight:normal; }
.orr-vbar .orr-vmenu button.on { color:#ff4500; font-weight:bold; }
.orr-vbig { position:absolute; top:50%; left:50%; z-index:4; width:64px; height:64px; margin:-32px 0 0 -32px; padding:0; border:0; border-radius:50%;
  background:rgba(0,0,0,.6); color:#fff; cursor:pointer; display:none; align-items:center; justify-content:center; }
.orr-vbig:hover, .orr-vbig:focus-visible { background:#ff4500; outline:none; }
.orr-vbig svg { width:32px; height:32px; fill:currentColor; margin-left:4px; }
.orr-vhas.orr-vfresh .orr-vbig { display:flex; }
.orr-vhas:fullscreen { display:flex; align-items:center; justify-content:center; width:100%; height:100%; background:#000; }
.orr-vhas:fullscreen video { width:100%; height:100%; max-width:none; max-height:none; object-fit:contain; }
/* content-width & font-size sliders (Options) */
html.orr-custom-width body { max-width:var(--orr-content-width); margin-left:auto; margin-right:auto; }
/* Zoomed in (fewer CSS pixels across), the 300px sidebar used to squeeze posts and comments
   into a one-word-wide column with nothing to scroll to. Keep a readable minimum width so
   the page overflows and scrolls sideways instead (trackpad / shift+wheel). Your custom
   content width wins if it's narrower; phones and tablets (html.orr-touch-ua) keep their
   own fit-to-width. (Not a hover/pointer media query: Chrome on Linux can report a
   touchpad laptop as hover:none.) */
html.orr-rebuilt:not(.orr-touch-ua) body { min-width:min(820px, var(--orr-content-width, 820px)); }
/* …and let it scroll: new Reddit's styles that survive the purge (styles its components
   attach to the document, <style class=…>, inline styles on <html>) can set overflow
   hidden on html/body — clipping whatever is off-screen, with no scrollbar. The image
   viewer and the big editor still lock scrolling while open. */
html.orr-rebuilt:not(.orr-lb-open):not(.orr-bigedit-open) { overflow:visible !important; }
html.orr-rebuilt body { overflow:visible !important; }
/* pinch zoom: our horizontal scrollbar for the magnified view (sized/placed by placePinchBar) */
#orr-pinchbar { position:absolute; z-index:2147483600; display:none; margin:0; padding:0; box-sizing:border-box; background:rgba(0,0,0,.12); cursor:pointer; touch-action:none; }
#orr-pinchbar .orr-pinchbar-thumb { position:absolute; background:rgba(0,0,0,.45); cursor:grab; }
#orr-pinchbar .orr-pinchbar-thumb:hover, #orr-pinchbar.orr-dragging .orr-pinchbar-thumb { background:rgba(0,0,0,.62); }
#orr-pinchbar.orr-dragging .orr-pinchbar-thumb { cursor:grabbing; }
html.orr-night #orr-pinchbar { background:rgba(255,255,255,.14); }
html.orr-night #orr-pinchbar .orr-pinchbar-thumb { background:rgba(255,255,255,.5); }
html.orr-custom-font #siteTable, html.orr-custom-font .commentarea { zoom:var(--orr-font-scale); }
/* image lightbox */
html.orr-lb-open { overflow:hidden; }
#orr-lightbox { position:fixed; inset:0; z-index:2147483640; background:rgba(0,0,0,.9); display:flex; align-items:center; justify-content:center; }
#orr-lightbox #orr-lb-img { max-width:95vw; max-height:92vh; transform-origin:center; user-select:none; box-shadow:0 4px 40px rgba(0,0,0,.6); }
#orr-lightbox .orr-lb-bar { position:absolute; top:0; left:0; right:0; height:38px; z-index:1; display:flex; align-items:center; gap:14px; padding:0 14px; color:#fff; font:13px verdana,sans-serif; background:linear-gradient(rgba(0,0,0,.55),transparent); }
#orr-lightbox #orr-lb-count { margin-right:auto; }
#orr-lightbox #orr-lb-caption { position:absolute; bottom:14px; left:50%; transform:translateX(-50%); z-index:1; max-width:min(80vw,60em); padding:6px 12px; border-radius:4px; color:#fff; font:14px/1.4 verdana,sans-serif; text-align:center; white-space:pre-line; overflow-wrap:anywhere; background:rgba(0,0,0,.7); }
#orr-lightbox #orr-lb-caption a { color:#8cf; }
#orr-lightbox .orr-lb-bar a { color:#8cf; text-decoration:none; }
#orr-lightbox .orr-lb-close { background:none; border:none; color:#fff; font-size:20px; cursor:pointer; line-height:1; }
#orr-lightbox .orr-lb-prev, #orr-lightbox .orr-lb-next { position:absolute; top:50%; transform:translateY(-50%); z-index:1; background:rgba(0,0,0,.4); color:#fff; border:none; font-size:40px; width:52px; height:82px; cursor:pointer; }
#orr-lightbox .orr-lb-prev { left:0; } #orr-lightbox .orr-lb-next { right:0; }
#orr-lightbox .orr-lb-prev:hover, #orr-lightbox .orr-lb-next:hover { background:rgba(0,0,0,.7); }
/* RES-style hover preview */
#orr-hoverimg { position:fixed; z-index:2147483630; display:none; pointer-events:none; background:#fff; border:1px solid #888; box-shadow:0 4px 20px rgba(0,0,0,.4); padding:2px; }
#orr-hoverimg img { display:block; max-width:44vw; max-height:80vh; }
.expando .orr-lazy-msg { color:#888; font-style:italic; padding:4px 0; }
/* search results: hover peek at a post (picture, link, text) */
#orr-hoverpost { position:fixed; z-index:2147483630; display:none; pointer-events:none; box-sizing:border-box; width:min(520px, 46vw);
  max-height:80vh; overflow:hidden; background:#fff; color:#222; border:1px solid #888; box-shadow:0 4px 20px rgba(0,0,0,.4);
  padding:8px 10px; font:12px verdana,arial,sans-serif; line-height:1.45; }
#orr-hoverpost .orr-peek-media { position:relative; margin-bottom:6px; }
#orr-hoverpost .orr-peek-media:not(.orr-peek-loaded) { min-height:120px; background:#eee; }
#orr-hoverpost .orr-peek-media:not(.orr-peek-loaded):before { content:"loading image\\2026"; position:absolute; left:8px; top:8px; color:#888; font-style:italic; }
#orr-hoverpost .orr-peek-media img { display:block; max-width:100%; max-height:45vh; margin:0 auto; }
#orr-hoverpost .orr-peek-badge { position:absolute; left:4px; top:4px; padding:1px 6px; border-radius:3px; background:rgba(0,0,0,.65); color:#fff; font-size:11px; }
#orr-hoverpost .orr-peek-link { color:#888; margin-bottom:6px; word-break:break-all; }
#orr-hoverpost .orr-peek-none { color:#888; font-style:italic; }
#orr-hoverpost .md { font-size:12px; max-width:none; }
#orr-hoverpost .md img { max-width:100%; height:auto; }
#orr-hoverpost.orr-peek-clipped:after { content:"\\2026 open the post to read the rest"; position:absolute; left:0; right:0; bottom:0;
  padding:22px 10px 6px; background:linear-gradient(rgba(255,255,255,0), #fff 55%); color:#888; font-style:italic; }
.orr-pdf { width:100%; height:80vh; background:#fff; }
.orr-pdf-open, .orr-embed-open { display:inline-block; margin-top:4px; font-size:11px; color:#369; }
.orr-directaudio { width:100%; max-width:640px; display:block; }
/* post expando images/videos scale to fit the window (never cut off); click opens the lightbox */
.orr-resizable { display:inline-block; overflow:hidden; max-width:100%; line-height:0; cursor:zoom-in; }
.orr-resizable img.preview { max-width:100%; max-height:80vh; width:auto; height:auto; object-fit:contain; display:block; }
.orr-gimg { max-width:100%; max-height:80vh; width:auto; height:auto; object-fit:contain; }
.orr-video-wrap video, .expando video, video.orr-directvideo { max-width:100%; max-height:80vh; height:auto; }
/* "Watch on Reddit" fallback for v.redd.it videos Reddit won't serve us */
.orr-video-note { font-size:x-small; color:#888; margin:4px 0; line-height:1.4; }
.orr-video-fallback { position:relative; display:inline-block; max-width:100%; min-width:320px; min-height:180px; background:#000; line-height:0; border-radius:3px; overflow:hidden; }
.orr-video-fallback .orr-video-poster { max-width:100%; max-height:80vh; display:block; opacity:.55; }
.orr-video-fallback .orr-watch-reddit { position:absolute; top:50%; left:50%; transform:translate(-50%,-50%);
  background:rgba(0,0,0,.78); color:#fff; padding:10px 16px; border-radius:6px; font:bold 14px verdana,sans-serif;
  text-decoration:none; line-height:normal; white-space:nowrap; }
.orr-video-fallback .orr-watch-reddit:hover { background:#d93a00; }
/* fixed-size thumbnails (uniform row height for easy scanning) */
html.orr-fixedthumbs .thing.link .thumbnail img { width:70px; height:70px; max-width:70px; object-fit:cover; }
/* NSFW / spoiler blur with click-to-reveal */
.expando.orr-nsfw, .expando.orr-spoiler { position:relative; }
.expando.orr-nsfw:not(.orr-revealed) .expando-container,
.expando.orr-spoiler:not(.orr-revealed) .expando-container { filter:blur(24px); pointer-events:none; }
.expando.orr-nsfw:not(.orr-revealed)::after { content:"NSFW \\2014 click to reveal"; }
.expando.orr-spoiler:not(.orr-revealed)::after { content:"spoiler \\2014 click to reveal"; }
.expando.orr-nsfw:not(.orr-revealed)::after, .expando.orr-spoiler:not(.orr-revealed)::after {
  position:absolute; top:8px; left:8px; z-index:3; background:rgba(0,0,0,.75); color:#fff;
  padding:3px 9px; border-radius:3px; font:bold 12px verdana, arial, helvetica, sans-serif; cursor:pointer; }
.orr-inf-sentinel { text-align:center; padding:10px; }
/* below a listing that ran out (showListEnd) */
.orr-list-end { text-align:center; padding:10px; color:#888; font-size:13px; }
.orr-read-status { position:fixed; left:50%; bottom:12px; transform:translateX(-50%); z-index:90; max-width:min(90vw,760px);
  padding:6px 12px; font-size:12px; color:#333; background:#f6f6f6; border:1px solid #ccc; border-radius:4px; box-shadow:0 2px 8px rgba(0,0,0,.2); }
.orr-read-status:empty { display:none; }
.orr-read-status a { font-weight:bold; white-space:nowrap; }
.orr-read-count { margin-left:8px; font-size:12px; color:#888; vertical-align:middle; }
.orr-read-count:empty { display:none; }
.tabmenu li.orr-read-tab { margin-left:12px; } /* (a gap: not a sort) */
.orr-read-count a { color:#888; }
.orr-read-status.orr-busy::before { content:""; display:inline-block; width:8px; height:8px; margin-right:7px; border-radius:50%;
  background:#ff8b60; vertical-align:middle; animation:orr-read-pulse 1s ease-in-out infinite alternate; }
@keyframes orr-read-pulse { from { opacity:.25; } to { opacity:1; } }
.orr-read-page #siteTable { padding-bottom:48px; } /* (the last row clear of the box) */
html.orr-night .orr-read-status { color:#ccc; background:#262626; border-color:#444; }
.orr-loading { color:#888; font-style:italic; font-size:13px; }
.orr-loading.orr-error { color:#c00; font-style:normal; font-weight:bold; }
a.orr-more { color:#369; }
/* The sidebar comes before the comments in the page, so while it's on screen the browser
   anchored the scroll position to it (scroll anchoring), and it never moves: anything above
   the comments that grew (a post's picture, an app post's box, a loaded reply) pushed what
   you were reading down. Anchored to the comments instead, the browser keeps them in place. */
html.orr-rebuilt .side { overflow-anchor:none; }
/* a thread's comments, laid out but unseen, while the replies on its first screen load (primeFirstScreen) */
html.orr-rebuilt .commentarea.orr-priming > .nestedlisting { visibility:hidden; }
.morecomments a.orr-more[data-orr-loading="1"] { color:#888; font-style:italic; }
#sr-header-area .sr-list { padding-left:8px; }
/* comment tools */
.author.submitter { color:#fff !important; background:#0079d3; padding:0 3px; border-radius:2px; text-decoration:none; }
a.orr-parent { color:#369; }
.orr-inline-media { margin:6px 0; }
.orr-flash { animation: orr-flash 1.3s ease-out; }
@keyframes orr-flash { from { background:#ffe9a8; } to { background:transparent; } }
#orr-cnav { position:fixed; right:12px; top:130px; z-index:2147483000; display:flex; flex-direction:column; gap:3px; }
#orr-cnav button { width:36px; height:26px; font:11px verdana, arial, helvetica, sans-serif; cursor:pointer; color:#369;
  background:#f6f7f8; border:1px solid #c7c7c7; border-radius:3px; padding:0; }
#orr-cnav button:hover { background:#e9f0f7; }
/* visited posts (persisted) */
.thing.orr-visited .title a:not(:hover) { color:#9b9b9b; }
/* keyboard-shortcuts help */
#orr-help { position:fixed; inset:0; z-index:2147483600; background:rgba(0,0,0,.55); display:flex; align-items:center; justify-content:center; }
#orr-help .orr-help-box { background:#fff; color:#111; border-radius:6px; padding:18px 22px; min-width:330px; box-shadow:0 6px 30px rgba(0,0,0,.4); font:13px verdana, arial, helvetica, sans-serif; }
#orr-help h2 { margin:0 0 12px; font-size:16px; }
#orr-help table { border-collapse:collapse; }
#orr-help td { padding:3px 12px 3px 0; }
#orr-help td.k { font-family:monospace; color:#369; white-space:nowrap; font-weight:bold; }
#orr-help .orr-help-close { margin:14px 0 0; color:#888; font-size:11px; }
/* loading skeleton */
#orr-skeleton { position:fixed; inset:0; background:#fff; z-index:2147483500; overflow:hidden; padding:0; }
#orr-skeleton .orr-sk-head { height:38px; background:#cee3f8; border-bottom:1px solid #5f99cf; }
#orr-skeleton .orr-sk-msg { padding:8px 18px 0; color:#888; font:italic 13px verdana, arial, helvetica, sans-serif; min-height:16px; }
#orr-skeleton .orr-sk-body { padding:10px 18px; max-width:800px; }
#orr-skeleton .orr-sk-row { display:flex; gap:10px; margin:0 0 16px; }
#orr-skeleton .orr-sk-thumb { width:70px; height:50px; border-radius:3px; background:#e6e6e6; flex:0 0 auto; }
#orr-skeleton .orr-sk-lines { flex:1; }
#orr-skeleton .orr-sk-line { height:12px; margin:4px 0; border-radius:3px; background:linear-gradient(90deg,#ededed 25%,#f6f6f6 50%,#ededed 75%); background-size:400% 100%; animation:orr-sk-shim 1.3s infinite; }
#orr-skeleton .orr-sk-line.w70 { width:70%; } #orr-skeleton .orr-sk-line.w40 { width:40%; }
@keyframes orr-sk-shim { from { background-position:100% 0; } to { background-position:0 0; } }
/* accessibility: skip link, visible focus, reduced motion */
#orr-skip { position:fixed; left:8px; top:-48px; z-index:2147483600; background:#5f99cf; color:#fff;
  padding:8px 14px; border-radius:0 0 4px 4px; font:bold 13px verdana, arial, helvetica, sans-serif; text-decoration:none; transition:top .15s ease; }
#orr-skip:focus { top:0; outline:2px solid #ff4500; }
.expando-button:focus-visible, a.expand:focus-visible, a.orr-parent:focus-visible, a.orr-gnav:focus-visible,
#orr-cnav button:focus-visible,
#orr-top:focus-visible, #orr-mute-all:focus-visible, .thing:focus-visible, a.orr-more:focus-visible {
  outline:2px solid #ff4500; outline-offset:2px; }
@media (prefers-reduced-motion: reduce) {
  .orr-flash, #orr-skeleton .orr-sk-line, #orr-skip { animation:none !important; transition:none !important; }
}
/* flair */
/* (link flair: old reddit's own .linkflairlabel style from the bundled CSS) */
.tagline .flair { display:inline-block; background:#f5f5f5; border:1px solid #ddd; border-radius:2px; padding:0 2px; margin:0 .5em; font-size:x-small; color:#545454; }
.orr-flair-emoji { height:1em; width:auto; vertical-align:text-bottom; }
/* keyword highlight */
.thing.orr-highlight > .entry { box-shadow:-4px 0 0 #ffb000; background:rgba(255,224,130,.16); }
/* download button */
a.orr-dl { position:absolute; top:8px; left:8px; z-index:6; background:rgba(0,0,0,.55); color:#fff; border-radius:4px; padding:1px 7px; font-size:14px; line-height:1.5; text-decoration:none; }
a.orr-dl:hover { background:rgba(0,0,0,.82); }
/* only while the pointer is over the picture/video (or the button has keyboard focus) */
a.orr-dl { opacity:0; transition:opacity .15s; }
.orr-resizable:hover > a.orr-dl, .orr-inline-img:hover > a.orr-dl, .orr-video-wrap:hover > a.orr-dl, a.orr-dl:focus-visible { opacity:1; }
/* inline spoiler tags: the bundled old-reddit CSS already hides
   .md-spoiler-text:not(.revealed) and reveals .revealed itself — the click handler
   just adds the .revealed class (old reddit's own JS isn't present). */
.md-spoiler-text:not(.revealed) { cursor:pointer; }
/* compact / density view */
html.orr-compact .thing .entry { line-height:1.2; }
html.orr-compact .thing.link { padding:1px 0; }
html.orr-compact .thing.link .expando { margin-top:3px; }
html.orr-compact .thing.link .tagline, html.orr-compact .thing.comment .tagline { font-size:x-small; }
html.orr-compact .thing.comment .child { margin-left:10px; }
html.orr-compact .midcol { margin-right:4px; }
/* high-contrast mode */
html.orr-contrast, html.orr-contrast .content, html.orr-contrast #siteTable, html.orr-contrast body { background:#fff !important; color:#000 !important; }
html.orr-contrast a, html.orr-contrast a * { color:#0000cc !important; }
html.orr-contrast a:visited { color:#551a8b !important; }
html.orr-contrast .tagline, html.orr-contrast .domain, html.orr-contrast .score, html.orr-contrast .md { color:#000 !important; }
html.orr-contrast .thing { border:1px solid #000 !important; }
html.orr-contrast.orr-night, html.orr-contrast.orr-night body, html.orr-contrast.orr-night .content, html.orr-contrast.orr-night #siteTable { background:#000 !important; color:#fff !important; }
html.orr-contrast.orr-night a, html.orr-contrast.orr-night a * { color:#7fd0ff !important; }
/* dyslexia-friendly font + spacing */
html.orr-dyslexic body, html.orr-dyslexic .md, html.orr-dyslexic .usertext-body, html.orr-dyslexic .title, html.orr-dyslexic .tagline {
  font-family:"Comic Sans MS","Trebuchet MS",Verdana,sans-serif !important; letter-spacing:.03em; word-spacing:.08em; line-height:1.6; }
html.orr-dyslexic .md p { margin-bottom:.7em; }
/* quick subreddit switcher */
#orr-qs { position:fixed; inset:0; z-index:2147483600; background:rgba(0,0,0,.45); display:flex; align-items:flex-start; justify-content:center; }
#orr-qs .orr-qs-box { margin-top:16vh; background:#fff; border-radius:8px; padding:14px; box-shadow:0 8px 30px rgba(0,0,0,.4); width:340px; max-width:90vw; }
#orr-qs input { width:100%; box-sizing:border-box; font:15px verdana, arial, helvetica, sans-serif; padding:8px 10px; border:1px solid #5f99cf; border-radius:5px; }
#orr-qs .orr-qs-hint { color:#888; font:11px verdana, arial, helvetica, sans-serif; margin-top:8px; }
html.orr-night #orr-qs .orr-qs-box { background:#242526; }
html.orr-night #orr-qs input { background:#111; color:#d7dadc; border-color:#474748; }
/* other discussions */
.orr-other-box { margin:10px; padding:8px 12px; background:#f6f7f8; border:1px solid #ddd; border-radius:4px; font-size:12px; }
.orr-other-box h4 { margin:0 0 6px; }
.orr-other-box ul { margin:0; padding-left:18px; }
html.orr-night .orr-other-box { background:#242526; border-color:#343536; }
/* logged-in actions: shown only when logged in; edit/delete only on your own things */
html:not(.orr-logged-in) .orr-li-only { display:none !important; }
/* thumbnails: 70px wide, at most 70 tall like old reddit's — a tall picture is cropped, not squashed */
#siteTable .thing.link > .thumbnail img { max-height:70px; object-fit:cover; }
/* a subreddit with thumbnails turned off (its own setting, as on old reddit) */
html.orr-nothumbs #siteTable .thing.link > .thumbnail { display:none !important; }
/* the default reddit logo while a subreddit's own header image shows: hidden even when the
   subreddit's style makes header links display:block (which beats the hidden attribute) */
#header-bottom-left > a[data-orr-default-header][hidden] { display:none !important; }
.flat-list > .orr-own-only { display:none !important; }
html.orr-logged-in .thing.orr-mine > .entry .flat-list > .orr-own-only { display:inline !important; }
html.orr-logged-in .thing.orr-mine > .entry .flat-list > .orr-not-own { display:none !important; }
.commentarea.orr-noreply .orr-reply-li { display:none !important; }
.thing > .midcol > .arrow { cursor:pointer; }
.thing > .midcol > .arrow:focus-visible { outline:2px solid #5f99cf; outline-offset:1px; }
.thing.orr-hidden-post { display:none !important; }
.orr-closed-note { margin:8px 10px; padding:6px 10px; max-width:600px; color:#555; background:#f6f6f6; border:1px solid #e3e3e3; border-radius:3px; font-size:12px; }
.orr-topform { margin:6px 0 10px 10px; }
.orr-editor { margin:6px 0 10px; }
.orr-editor .usertext-edit { width:auto; max-width:600px; }
.orr-editor .usertext-edit textarea { width:100%; box-sizing:border-box; height:100px; min-height:60px; resize:vertical; font:13px/1.4 verdana,arial,sans-serif; padding:4px; }
.orr-editor .usertext-buttons { margin-top:5px; }
.orr-editor .usertext-buttons button { margin-right:4px; }
.orr-editor .status { font-size:small; margin-left:6px; color:#555; }
.orr-editor .status.error, .orr-reportform .status.error { color:#c00; }
.orr-ed-preview-box { margin-top:6px; padding-top:4px; border-top:1px dotted #c0c0c0; }
.orr-ed-label { font-size:x-small; color:#888; text-transform:uppercase; letter-spacing:.05em; }
.orr-ed-preview { padding:4px 0; }
.orr-editor.orr-bigedit { position:fixed; inset:4vh 4vw; z-index:2147483500; margin:0; padding:12px; background:#fff; border-radius:6px; box-shadow:0 8px 40px rgba(0,0,0,.45); overflow:auto; }
.orr-editor.orr-bigedit .usertext-edit { max-width:none; height:100%; box-sizing:border-box; display:grid; grid-template-columns:1fr 1fr; grid-template-rows:1fr auto auto; gap:0 14px; }
.orr-editor.orr-bigedit .usertext-edit > .md { grid-column:1; grid-row:1; }
.orr-editor.orr-bigedit .usertext-edit textarea { height:100%; min-height:240px; resize:none; }
.orr-editor.orr-bigedit .bottom-area, .orr-editor.orr-bigedit .orr-markhelp { grid-column:1; }
.orr-editor.orr-bigedit .orr-ed-preview-box { display:block !important; grid-column:2; grid-row:1 / span 3; margin:0; border:0; overflow:auto; }
html.orr-bigedit-open { overflow:hidden; }
@media (max-width:700px) {
  .orr-editor.orr-bigedit .usertext-edit { grid-template-columns:1fr; grid-template-rows:minmax(200px,1fr) auto auto auto; }
  .orr-editor.orr-bigedit .orr-ed-preview-box { grid-column:1; grid-row:auto; }
}
.orr-reportform { margin:6px 0 8px; padding:8px 10px; max-width:460px; background:#f6f7f8; border:1px solid #e0e0e0; border-radius:3px; font-size:12px; }
.orr-reportform .orr-rf-title { font-weight:bold; margin-bottom:4px; }
.orr-reportform .orr-rf-group { margin:6px 0 2px; color:#555; }
.orr-reportform .orr-rf-opt { display:block; margin:2px 0; cursor:pointer; }
.orr-reportform input[type=text] { width:240px; max-width:100%; font-size:12px; }
.orr-reportform .orr-rf-buttons { margin-top:6px; }
.orr-rf-done, .orr-sent-note { margin:4px 0; color:#2e8b3a; font-size:12px; }
a.orr-reported { color:#888 !important; cursor:default; text-decoration:none !important; }
.orr-del-confirm { color:#c00; }
.orr-uservotes { margin-left:3px; font-size:x-small; font-weight:bold; }
.orr-uservotes.orr-uv-pos { color:#ff8b60; }
.orr-uservotes.orr-uv-neg { color:#9494ff; }
.messages-page .orr-empty { margin:10px; color:#888; }
.profile-page .orr-login-to-see p { margin:10px 5px; font-size:larger; }
html.orr-night .orr-editor textarea, html.orr-night .orr-reportform input[type=text] { background:#111 !important; color:#d7dadc !important; border-color:#474748 !important; }
html.orr-night .orr-editor.orr-bigedit, html.orr-night .orr-reportform, html.orr-night .orr-closed-note { background:#242526 !important; border-color:#343536 !important; color:#d7dadc !important; }
html.orr-night .message.new > .entry { background:#2a2b2c !important; border-color:#343536 !important; }
html.orr-night .orr-markhelp tr:first-child { background:#3a3a1f !important; }
html.orr-night .orr-markhelp td { border-color:#474748 !important; }
html.orr-night .link .midcol .score.likes { color:#ff8b60 !important; }
html.orr-night .link .midcol .score.dislikes { color:#9494ff !important; }`;

  const NIGHT_CSS = `
html.orr-night, html.orr-night body, html.orr-night .content, html.orr-night #siteTable,
html.orr-night .commentarea, html.orr-night shreddit-app { background:#1a1a1b !important; color:#d7dadc !important; }
html.orr-night a, html.orr-night a * { color:#6cb0ff !important; }
html.orr-night a:visited, html.orr-night a:visited * { color:#b39ddb !important; }
html.orr-night .thing, html.orr-night .thing.comment { background:transparent !important; }
html.orr-night .thing { border-color:#343536 !important; }
html.orr-night .tagline, html.orr-night .domain, html.orr-night .score, html.orr-night .rank { color:#818384 !important; }
html.orr-night .md, html.orr-night .usertext-body, html.orr-night .md * { background:transparent !important; color:#d7dadc !important; }
html.orr-night .commentarea.orr-foldread .thing.comment.orr-clamped:not(.orr-read-open) > .entry > .usertext-body:after {
  background:linear-gradient(rgba(26,26,27,0), #1a1a1b 65%) !important; color:#6ca6e0; }
html.orr-night .side .spacer > *, html.orr-night .titlebox, html.orr-night .sidecontentbox {
  background:#242526 !important; border-color:#343536 !important; color:#d7dadc !important; }
html.orr-night .orr-poll-option { background:#242526 !important; border-color:#343536 !important; }
html.orr-night .orr-poll-bar { background:#2a3f55 !important; }
html.orr-night .orr-poll-title, html.orr-night .orr-poll-count { color:#d7dadc !important; }
html.orr-night .linkinfo .shortlink input { background:#111 !important; color:#d7dadc !important; border-color:#474748 !important; }
html.orr-night #search input[type=text] { background:#111 !important; color:#d7dadc !important; border-color:#474748 !important; }
html.orr-night #header { background:#20303f !important; border-color:#14202b !important; }
html.orr-night .tabmenu li a, html.orr-night #header-bottom-right, html.orr-night #header-bottom-right a { color:#d7dadc !important; }
html.orr-night #header-bottom-right { background:#2a2f31 !important; }
html.orr-night .thing.comment .child { border-color:#343536 !important; }
html.orr-night #orr-hovercard { background:#242526 !important; color:#d7dadc !important; }
html.orr-night #orr-hoverpost { background:#1a1a1b !important; color:#d7dadc !important; border-color:#474748 !important; }
html.orr-night #orr-hoverpost .orr-peek-media:not(.orr-peek-loaded) { background:#272729; }
html.orr-night #orr-hoverpost.orr-peek-clipped:after { background:linear-gradient(rgba(26,26,27,0), #1a1a1b 55%); }
html.orr-night .menuarea { background:transparent !important; color:#d7dadc !important; }
html.orr-night .orr-inline-img img { border-color:#343536 !important; }
html.orr-night .side, html.orr-night .side * { background-color:transparent !important; }
html.orr-night .side .sidecontentbox, html.orr-night .side .titlebox { border-color:#343536 !important; }
html.orr-night .tabmenu li a { background-color:#223244 !important; border-color:#14202b !important; color:#cfe0f0 !important; }
html.orr-night .tabmenu li.selected a { background-color:#1a1a1b !important; color:#ff7043 !important; }
html.orr-night #search input[type=submit] { filter:invert(0.85); }
html.orr-night #orr-cnav button { background:#242526 !important; border-color:#343536 !important; color:#6cb0ff !important; }
html.orr-night #orr-cnav button:hover { background:#2f3132 !important; }
html.orr-night .author.submitter { background:#1667b8 !important; color:#fff !important; }
html.orr-night .orr-flash { animation:orr-flash-n 1.3s ease-out; }
@keyframes orr-flash-n { from { background:#4a441f; } to { background:transparent; } }
html.orr-night #orr-help .orr-help-box { background:#242526 !important; color:#d7dadc !important; }
html.orr-night #orr-help td.k { color:#6cb0ff !important; }
html.orr-night .thing.orr-visited .title a:not(:hover) { color:#6a6a6b !important; }
html.orr-night #orr-skeleton { background:#1a1a1b; }
html.orr-night #orr-skeleton .orr-sk-head { background:#20303f; border-color:#14202b; }
html.orr-night #orr-skeleton .orr-sk-thumb { background:#2f3132; }
html.orr-night #orr-skeleton .orr-sk-line { background:linear-gradient(90deg,#2a2b2c 25%,#343536 50%,#2a2b2c 75%); background-size:400% 100%; }`;

  function injectStaticCss() {
    if (!document.getElementById("orr-enhance-css")) {
      const s = document.createElement("style");
      s.id = "orr-enhance-css";
      s.textContent = ENHANCE_CSS + "\n" + NIGHT_CSS;
      (document.head || document.documentElement).appendChild(s);
    }
  }
  function applyNight() {
    document.documentElement.classList.toggle("orr-night", !!nightModeOn);
    syncSubTheme(); // a subreddit's own look steps aside in night mode
  }

  function ensureUiChrome() {
    if (!document.body) return;
    if (!document.getElementById("orr-skip")) {
      const sk = document.createElement("a");
      sk.id = "orr-skip";
      sk.href = "#siteTable";
      sk.textContent = "Skip to content";
      sk.addEventListener("click", (e) => {
        e.preventDefault();
        const t = document.getElementById("siteTable");
        if (t) { t.setAttribute("tabindex", "-1"); t.focus(); t.scrollIntoView(); }
      });
      document.body.insertBefore(sk, document.body.firstChild);
    }
    if (!document.getElementById("orr-top")) {
      const b = document.createElement("div");
      b.id = "orr-top";
      b.textContent = "↑ top";
      b.addEventListener("click", () => window.scrollTo({ top: 0, behavior: SB }));
      document.body.appendChild(b);
    }
    if (!document.getElementById("orr-mute-all")) {
      const m = document.createElement("button");
      m.id = "orr-mute-all";
      m.type = "button";
      m.addEventListener("click", () => setVideoMuted(!orrVideoMuted));
      document.body.appendChild(m);
      paintMuteAllBtn();
    }
    updateMuteAllVisibility();
    if (!document.getElementById("orr-hovercard")) {
      const c = document.createElement("div");
      c.id = "orr-hovercard";
      c.style.display = "none";
      document.body.appendChild(c);
    }
    // (no always-on "?" button: old reddit had none — the ? key still opens the shortcuts help)
  }

  // Keep OUR #orr-top the only back-to-top: hide any rival floating "back to top"
  // control (from RES, a subreddit stylesheet, or a new-Reddit remnant) so there
  // aren't two. Conservative: only fixed/sticky floating chrome named exactly like a
  // back-to-top; never our own elements or in-content sort links.
  function hideRivalBackToTop() {
    let els;
    try { els = document.querySelectorAll("body > *, body > * > *, body > * > * > *"); } catch (e) { return; }
    els.forEach((el) => {
      const id = el.id || "";
      if (id === "orr-top" || id.indexOf("orr-") === 0) return; // our chrome
      if (el.dataset && el.dataset.orrRivalHidden) return;
      if (el.closest && el.closest("#siteTable, .commentarea, .content, .side, #header, #sr-header-area")) return;
      const cs = getComputedStyle(el);
      if (cs.position !== "fixed" && cs.position !== "sticky") return;
      const name = (((el.getAttribute && (el.getAttribute("aria-label") || el.getAttribute("title"))) || "") + " " +
        (el.childElementCount === 0 ? (el.textContent || "") : "")).trim();
      const arrowsOnly = /[↑⬆▲🔝]/.test(name) && /^[↑⬆▲🔝^\s]+$/.test(name);
      const clean = name.replace(/[↑⬆▲🔝^]/g, " ").replace(/\s+/g, " ").trim().toLowerCase();
      if (arrowsOnly || /^(?:back to top|scroll to top|to top|top)$/.test(clean)) {
        el.style.setProperty("display", "none", "important");
        if (el.dataset) el.dataset.orrRivalHidden = "1";
      }
    });
  }

  // ---- keyboard navigation ----
  let kbIdx = -1;
  function kbThings() {
    const inComments = !!document.querySelector(".commentarea");
    const sel = inComments ? ".nestedlisting > .thing.comment" : "#siteTable > .thing.link:not(.orr-filtered):not(.orr-hidden-post)";
    return Array.from(document.querySelectorAll(sel));
  }
  function kbSelect(i) {
    const things = kbThings();
    if (!things.length) return;
    kbIdx = Math.max(0, Math.min(i, things.length - 1));
    things.forEach((t) => t.classList.remove("orr-kb-sel"));
    const el = things[kbIdx];
    el.classList.add("orr-kb-sel");
    el.scrollIntoView({ block: "center", behavior: SB });
    if (!el.hasAttribute("tabindex")) el.setAttribute("tabindex", "-1");
    try { el.focus({ preventScroll: true }); } catch (e) { /* older browsers */ }
  }
  function kbCurrent() {
    const things = kbThings();
    return kbIdx >= 0 ? things[kbIdx] : null;
  }
  function handleKeydown(e) {
    if (!active || e.ctrlKey || e.metaKey || e.altKey) return;
    const tag = (document.activeElement && document.activeElement.tagName) || "";
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
    if (document.getElementById("orr-lightbox")) return; // the lightbox owns its own keys
    // a video player (addVideoControls) has Space and ←/→ while it has focus; other keys stay yours
    if ((e.key === " " || e.key === "ArrowLeft" || e.key === "ArrowRight") &&
        document.activeElement && document.activeElement.closest && document.activeElement.closest(".orr-vhas")) return;
    // Special / contextual keys (not remappable).
    if (e.key === "Enter") { runKeyAction("open"); return; }
    if (e.key === "Escape") {
      if (document.getElementById("orr-help")) { closeHelp(); e.preventDefault(); }
      else if (stopNewSearch()) e.preventDefault(); // "n" was loading more comments to find new ones
      else if (stopReadChecks()) e.preventDefault(); // the "read" page was checking threads
      else hideHoverCard();
      return;
    }
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      if (hoverGallery) { navGallery(hoverGallery, e.key === "ArrowRight" ? 1 : -1); e.preventDefault(); }
      return;
    }
    const action = keyToActionMap()[e.key];
    if (action) { runKeyAction(action); e.preventDefault(); }
  }

  // ---- collapse comments ----
  // Collapsing via CSS doesn't pause embedded media — same issue the
  // post-level expando toggle handles. A comment can carry a v.redd.it/direct
  // <video> or an external embed <iframe> (expandCommentMedia), either of
  // which keeps playing (and, for an iframe, keeps making sound) while hidden.
  //
  // For iframes: blanking .src (the obvious approach) isn't reliable — some
  // embedded players (confirmed: YouTube's) can keep playing audio briefly or
  // indefinitely afterward regardless. Fully detaching the iframe is the one
  // technique guaranteed to tear down whatever the embedded page was doing;
  // its markup is saved on a placeholder so it can be recreated on restore.
  function stopHiddenMedia(root) {
    if (!root) return;
    root.querySelectorAll("video").forEach((v) => { v.dataset.orrWant = "pause"; try { v.pause(); } catch (e) {} });
    root.querySelectorAll("iframe.orr-embed").forEach((f) => {
      const placeholder = document.createElement("span");
      placeholder.className = "orr-embed-removed";
      placeholder.dataset.orrHtml = f.outerHTML;
      f.replaceWith(placeholder);
    });
  }
  function resumeHiddenMedia(root) {
    if (!root) return;
    root.querySelectorAll(".orr-embed-removed").forEach((ph) => {
      const html = ph.dataset.orrHtml;
      if (html) ph.outerHTML = html;
    });
  }

  // Wires the "Enable X previews" button in oembedGatedEmbed() placeholders and
  // upgrades any already-permitted placeholders by fetching the oEmbed data and
  // rendering it natively (see renderOembedNode; the fetch happens in background.js,
  // not here, since a content-script fetch is also bound by the page's CSP
  // connect-src). Scoped per platform: granting Bluesky must never silently also
  // grant Twitter/X.
  const embedPermissionCache = {}; // platform -> boolean; absent = not checked yet
  function checkEmbedPermission(platform) {
    if (embedPermissionCache[platform] !== undefined) return Promise.resolve(embedPermissionCache[platform]);
    return Promise.resolve(api.runtime.sendMessage({ type: "orr-check-embed-permission", platform }))
      .then((res) => { embedPermissionCache[platform] = !!(res && res.granted); return embedPermissionCache[platform]; })
      .catch(() => false);
  }
  // Render an oEmbed preview WITHOUT ever injecting the provider's HTML into the
  // live page — that would be an XSS hole on the logged-in reddit.com origin
  // (stripping <script> is not enough: onerror/onload attributes, iframes, and
  // javascript: URLs all survive and activate on insertion). Quote text is read
  // out of the provider markup in an INERT DOMParser document — no browsing
  // context, so nothing loads, no script runs, no handler fires — and re-emitted
  // as textContent; links and media are rebuilt with scheme-validated attributes.
  function safeHttpUrl(u) {
    try { const p = new URL(u, location.href); return (p.protocol === "https:" || p.protocol === "http:") ? p.href : null; }
    catch (e) { return null; }
  }
  function externalLinkNode(href, label, msg) {
    const div = document.createElement("div");
    div.className = "expando-container orr-embed-gate";
    const p = document.createElement("p");
    p.textContent = msg || ("Reddit blocks " + label + " previews from loading inline.");
    div.appendChild(p);
    const safe = safeHttpUrl(href);
    if (safe) {
      const a = document.createElement("a");
      a.href = safe; a.target = "_blank"; a.rel = "noopener noreferrer";
      a.textContent = "open on " + label + " instead ↗";
      div.appendChild(a);
    }
    return div;
  }
  function oembedQuoteText(html) {
    let doc;
    try { doc = parseInert(html); }
    catch (e) { return ""; }
    const el = doc.querySelector("blockquote p") || doc.querySelector("blockquote") || doc.body;
    return el ? el.textContent.replace(/\s+/g, " ").trim() : "";
  }
  // A whole Bluesky / Twitter/X post (kind "post", from background.js): author, text, pictures,
  // video, link card, a quoted post, counts. Built as nodes: text only ever via textContent,
  // every href/src through safeHttpUrl (background.js already keeps media to each platform's
  // own hosts). Pictures open in the lightbox (data-orr-full, data-caption: their alt text);
  // a post marked sensitive keeps its pictures blurred until you click them.
  function socialEl(tag, cls, text) {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text) el.textContent = text;
    return el;
  }
  function socialLink(href, cls, text) {
    const url = safeHttpUrl(href);
    const a = socialEl(url ? "a" : "span", cls, text);
    if (url) { a.href = url; a.target = "_blank"; a.rel = "noopener noreferrer"; }
    return a;
  }
  function socialImg(src, cls, alt) {
    const url = safeHttpUrl(src);
    if (!url) return null;
    const im = socialEl("img", cls);
    im.src = url;
    im.alt = alt || "";
    im.loading = "lazy";
    im.decoding = "async";
    im.referrerPolicy = "no-referrer";
    return im;
  }
  function socialCount(n) {
    return n >= 1e6 ? (n / 1e6).toFixed(1).replace(/\.0$/, "") + "M" : n >= 1e4 ? Math.round(n / 1e3) + "k" : n >= 1e3 ? (n / 1e3).toFixed(1).replace(/\.0$/, "") + "k" : String(n);
  }
  function renderSocialPost(d, label, quoted) {
    const box = socialEl("div", quoted ? "orr-social orr-social-quoted" : "expando-container orr-oembed orr-social");
    if (!d || d.unavailable) {
      box.appendChild(socialEl("div", "orr-social-gone", "The quoted post isn't available."));
      return box;
    }
    // author · when
    const a = d.author || {};
    const head = socialEl("div", "orr-social-head");
    const who = socialLink(a.url, "orr-social-who");
    const av = socialImg(a.avatar, "orr-social-avatar", "");
    if (av) who.appendChild(av);
    if (a.name) who.appendChild(socialEl("span", "orr-social-name", a.name));
    if (a.handle) who.appendChild(socialEl("span", "orr-social-handle", "@" + a.handle));
    head.appendChild(who);
    const t = Date.parse(d.created || "");
    if (t) {
      head.appendChild(socialEl("span", "orr-social-dot", "·"));
      const when = socialLink(d.url, "orr-social-time", formatAge(t / 1000));
      when.title = new Date(t).toLocaleString();
      head.appendChild(when);
    }
    box.appendChild(head);
    // text, with its links
    const segs = Array.isArray(d.segments) ? d.segments : [];
    if (segs.some((s) => s && s.t)) {
      const text = socialEl("div", "orr-social-text");
      segs.forEach((s) => {
        if (!s || typeof s.t !== "string") return;
        if (s.h && safeHttpUrl(s.h)) text.appendChild(socialLink(s.h, "", s.t));
        else text.appendChild(document.createTextNode(s.t));
      });
      box.appendChild(text);
    }
    // pictures / video
    const media = socialEl("div", "orr-social-media");
    const imgs = Array.isArray(d.images) ? d.images : [];
    if (imgs.length) media.classList.add("orr-social-n" + Math.min(4, imgs.length));
    imgs.forEach((im) => {
      const el = socialImg(im && im.src, "orr-social-img", im && im.alt);
      if (!el) return;
      const full = safeHttpUrl(im.full);
      if (full) el.setAttribute("data-orr-full", full);
      if (im.alt) { el.setAttribute("data-caption", im.alt); el.title = im.alt; }
      if (imgs.length === 1 && im.w && im.h) { el.width = im.w; el.height = im.h; }
      media.appendChild(el);
    });
    if (d.video && safeHttpUrl(d.video.src)) {
      const v = socialEl("video", "orr-directvideo");
      v.preload = "none";
      v.controls = true;
      v.setAttribute("playsinline", "");
      const poster = safeHttpUrl(d.video.poster);
      if (poster) v.poster = poster;
      if (d.video.gif) { v.loop = true; v.muted = true; v.setAttribute("muted", ""); v.setAttribute("data-orr-gif", ""); }
      if (d.video.w && d.video.h) { v.width = d.video.w; v.height = d.video.h; }
      const src = socialEl("source");
      src.src = safeHttpUrl(d.video.src);
      src.type = "video/mp4";
      v.appendChild(src);
      media.appendChild(v);
    } else if (d.videoLink) {
      // (a video we can't play here: its picture, linking to the post)
      const link = socialLink(d.url, "orr-social-videolink");
      const pic = socialImg(d.videoLink.poster, "orr-social-poster", d.videoLink.alt);
      if (pic) link.appendChild(pic);
      link.appendChild(socialEl("span", "orr-social-play", "▶ play on " + label));
      media.appendChild(link);
    }
    if (media.childNodes.length) {
      if (d.nsfw) {
        media.classList.add("orr-social-nsfw");
        const show = socialEl("button", "orr-social-reveal", "sensitive — click to show");
        show.type = "button";
        show.addEventListener("click", (e) => { e.preventDefault(); e.stopPropagation(); media.classList.remove("orr-social-nsfw"); show.remove(); });
        media.appendChild(show);
      }
      box.appendChild(media);
    }
    // a link card
    if (d.card && safeHttpUrl(d.card.url)) {
      const card = socialLink(d.card.url, "orr-social-card");
      const thumb = socialImg(d.card.thumb, "orr-social-cardimg", "");
      if (thumb) card.appendChild(thumb);
      const body = socialEl("span", "orr-social-cardbody");
      if (d.card.title) body.appendChild(socialEl("span", "orr-social-cardtitle", d.card.title));
      if (d.card.description) body.appendChild(socialEl("span", "orr-social-carddesc", d.card.description));
      try { body.appendChild(socialEl("span", "orr-social-carddomain", new URL(d.card.url).hostname.replace(/^www\./, ""))); } catch (e) { /* ignore */ }
      card.appendChild(body);
      box.appendChild(card);
    }
    // the quoted post (one level)
    if (!quoted && d.quote) box.appendChild(renderSocialPost(d.quote, label, true));
    // replies · reposts · likes · view on …
    if (!quoted) {
      const foot = socialEl("div", "orr-social-foot");
      const c = d.counts || {};
      [["replies", "replies"], ["reposts", "reposts"], ["likes", "likes"]].forEach(([k, word]) => {
        if (Number.isFinite(c[k])) foot.appendChild(socialEl("span", "orr-social-count", socialCount(c[k]) + " " + (c[k] === 1 ? word.replace(/ies$/, "y").replace(/s$/, "") : word)));
      });
      foot.appendChild(socialLink(d.url, "orr-oembed-link", "View on " + label + " ↗"));
      box.appendChild(foot);
    }
    return box;
  }
  function renderOembedNode(data, href, label) {
    if (!data) return null;
    if (data.kind === "post") return renderSocialPost(data, label, false);
    if (data.kind === "media") {
      const url = safeHttpUrl(data.url);
      if (!url) return null;
      const wrap = document.createElement("div");
      wrap.className = "expando-container orr-oembed";
      const w = Number.isFinite(data.width) ? data.width : 480;
      let media;
      if (data.mediaType === "video") {
        media = document.createElement("video");
        media.controls = true; media.loop = true; media.preload = "metadata";
        const s = document.createElement("source"); s.src = url; media.appendChild(s);
      } else {
        media = document.createElement("img");
        media.src = url;
        if (Number.isFinite(data.height)) media.height = data.height;
      }
      media.width = w;
      // If reddit's own img-src/media-src blocks the provider host, the load
      // fails — degrade to a plain link rather than a broken frame.
      media.addEventListener("error", () => {
        if (wrap.isConnected) wrap.replaceWith(externalLinkNode(href, label, "Couldn't load the " + label + " preview."));
      }, { once: true });
      wrap.appendChild(media);
      return wrap;
    }
    // quote providers (bluesky, twitter)
    const text = oembedQuoteText(data.html);
    const author = typeof data.author === "string" ? data.author.trim() : "";
    if (!text && !author) return null;
    const wrap = document.createElement("div");
    wrap.className = "expando-container orr-oembed orr-oembed-quote";
    if (author) { const a = document.createElement("div"); a.className = "orr-oembed-author"; a.textContent = author; wrap.appendChild(a); }
    if (text) { const t = document.createElement("div"); t.className = "orr-oembed-text"; t.textContent = text; wrap.appendChild(t); }
    const safe = safeHttpUrl(href);
    if (safe) {
      const a = document.createElement("a");
      a.className = "orr-oembed-link"; a.href = safe; a.target = "_blank"; a.rel = "noopener noreferrer";
      a.textContent = "View on " + label + " ↗";
      wrap.appendChild(a);
    }
    return wrap;
  }
  function upgradeEmbedGate(gate) {
    if (gate.dataset.orrUpgrading) return; // don't double-fetch if wireEmbedGates re-runs mid-flight
    gate.dataset.orrUpgrading = "1";
    const platform = gate.getAttribute("data-embed-platform");
    const href = gate.getAttribute("data-embed-href");
    const label = gate.getAttribute("data-embed-label") || platform;
    gate.removeAttribute("data-embed-platform"); // so a concurrent re-scan can't match it again while in flight
    gate.textContent = "";
    const loading = document.createElement("p");
    loading.textContent = "Loading preview…";
    gate.appendChild(loading);
    const fail = () => { if (gate.isConnected) gate.replaceWith(externalLinkNode(href, label, "Couldn't load the " + label + " preview.")); };
    Promise.resolve(api.runtime.sendMessage({ type: "orr-fetch-oembed", platform, href }))
      .then((res) => {
        if (!gate.isConnected) return;
        const node = res && res.data ? renderOembedNode(res.data, href, label) : null;
        if (!node) { fail(); return; }
        gate.replaceWith(node);
        if (node.querySelector("video")) { enhanceVideoControls(node); hideVideoControls(node); } // (a tweet's video)
      })
      .catch(fail);
  }
  // A gate hidden inside a collapsed expando (display:none) has no offsetParent.
  // We don't fetch previews for those — it would fire a background request, and
  // reveal the post view to the provider, for every off-screen post on the page.
  // They're upgraded when the user expands the post (the expando handler re-runs
  // wireEmbedGates on the revealed content).
  function gateVisible(g) {
    return !!g && g.isConnected && (g.offsetParent !== null || g.getClientRects().length > 0);
  }
  function wireEmbedGates(scope) {
    const root = scope && scope.querySelectorAll ? scope : document;
    const gates = root.querySelectorAll(".orr-embed-gate[data-embed-platform]");
    if (!gates.length) return;
    const byPlatform = {};
    gates.forEach((g) => {
      const platform = g.getAttribute("data-embed-platform");
      (byPlatform[platform] || (byPlatform[platform] = [])).push(g);
    });
    Object.keys(byPlatform).forEach((platform) => {
      const platformGates = byPlatform[platform];
      checkEmbedPermission(platform).then((granted) => {
        if (granted) {
          platformGates.forEach((g) => { if (gateVisible(g)) upgradeEmbedGate(g); });
          return;
        }
        platformGates.forEach((g) => {
          if (g.dataset.orrGateWired) return;
          g.dataset.orrGateWired = "1";
          const btn = g.querySelector(".orr-embed-allow");
          if (!btn) return;
          const label = g.getAttribute("data-embed-label") || "";
          const resetLabel = () => { btn.disabled = false; btn.textContent = "Enable " + label + " previews"; };
          btn.addEventListener("click", () => {
            btn.disabled = true;
            btn.textContent = "Requesting…";
            Promise.resolve(api.runtime.sendMessage({ type: "orr-request-embed-permission", platform }))
              .then((res) => {
                if (res && res.granted) {
                  embedPermissionCache[platform] = true;
                  document
                    .querySelectorAll('.orr-embed-gate[data-embed-platform="' + platform + '"]')
                    .forEach((gg) => { if (gateVisible(gg)) upgradeEmbedGate(gg); });
                } else {
                  resetLabel();
                }
              })
              .catch(() => resetLabel());
          });
        });
      });
    });
  }

  function toggleCollapse(expandLink) {
    const thing = expandLink.closest(".thing.comment");
    if (!thing) return;
    const collapsed = thing.classList.toggle("collapsed");
    expandLink.innerHTML = collapsed ? "[+]" : "[&ndash;]";
    expandLink.setAttribute("aria-expanded", collapsed ? "false" : "true");
    expandLink.setAttribute("aria-label", collapsed ? "expand comment" : "collapse comment");
    persistCollapse(thing, collapsed);
    if (collapsed) { stopHiddenMedia(thing); keepOnScreen(thing); }
    else { resumeHiddenMedia(thing); clampReadBodies(); } // expanding a thread reveals read bodies → add their expand hint
    syncCollapseAllLink();
  }

  // ---- gallery nav ----
  let hoverGallery = null; // gallery under the pointer, for arrow-key navigation
  function navGallery(gal, dir) {
    if (!gal) return;
    const imgs = Array.from(gal.querySelectorAll(".orr-gimg"));
    const n = imgs.length;
    if (!n) return;
    let idx = parseInt(gal.getAttribute("data-idx") || "0", 10);
    idx = (idx + dir + n) % n;
    gal.setAttribute("data-idx", String(idx));
    imgs.forEach((im, i) => im.classList.toggle("active", i === idx));
    const cnt = gal.querySelector(".orr-gcount");
    if (cnt) cnt.textContent = idx + 1 + " / " + n;
    const cap = gal.querySelector(":scope > .orr-gcaption");
    if (cap) paintCaption(cap, imgCaption(imgs[idx]));
  }
  // (a gallery picture's caption, from what postExpandoContent put on it)
  function imgCaption(im) {
    return galleryCaption({ caption: (im && im.getAttribute("data-caption")) || "", outbound_url: (im && im.getAttribute("data-caption-link")) || "" });
  }
  // Show a caption in `box`, as galleryCaptionHtml would (built as nodes: text stays text).
  function paintCaption(box, c) {
    box.textContent = "";
    if (!c) return;
    if (c.caption) {
      const t = document.createElement("span");
      t.className = "orr-gcaption-text";
      t.textContent = c.caption;
      box.appendChild(t);
    }
    if (c.link) {
      if (c.caption) box.appendChild(document.createTextNode(" "));
      const a = document.createElement("a");
      a.className = "orr-gcaption-link";
      a.href = c.link; // (http(s) only: galleryCaption)
      a.target = "_blank";
      a.rel = "noopener noreferrer nofollow ugc";
      a.textContent = c.site || c.link;
      box.appendChild(a);
    }
  }
  function galleryNav(navEl) {
    navGallery(navEl.closest(".orr-gallery"), parseInt(navEl.getAttribute("data-d") || "1", 10));
  }

  // ---- user tags ----
  const TAG_COLORS = ["#ff4500", "#0079d3", "#46a758", "#a333c8", "#c69026", "#008985"];
  function tagColor(name) {
    let h = 0;
    for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
    return TAG_COLORS[h % TAG_COLORS.length];
  }
  function patchTags(scope) {
    const root = scope && scope.querySelectorAll ? scope : document;
    root.querySelectorAll("a.author").forEach((a) => {
      if (a.dataset.orrTagged) return;
      const m = /\/user\/([^/?#]+)/.exec(a.getAttribute("href") || "");
      if (!m) return;
      a.dataset.orrTagged = "1";
      const t = dataCache.userTags[m[1].toLowerCase()];
      if (t) {
        const span = document.createElement("span");
        span.className = "orr-usertag";
        span.style.background = t.color || "#888";
        span.textContent = t.text;
        a.insertAdjacentElement("afterend", span);
      }
    });
    patchUserVotes(root);
    addQuickActions(root);
  }
  function promptTag(username) {
    const key = username.toLowerCase();
    const cur = dataCache.userTags[key];
    const text = window.prompt("Tag for u/" + username + " (blank to remove):", cur ? cur.text : "");
    if (text === null) return;
    if (!text.trim()) delete dataCache.userTags[key];
    else dataCache.userTags[key] = { text: text.trim(), color: cur ? cur.color : tagColor(key) };
    ORR.setPrefs({ userTags: dataCache.userTags });
    // repaint: clear markers so patchTags re-runs
    document.querySelectorAll("a.author[data-orr-tagged]").forEach((a) => delete a.dataset.orrTagged);
    document.querySelectorAll(".orr-usertag").forEach((s) => s.remove());
    patchTags(document);
    hideHoverCard();
  }
  function toggleFavoriteSub(sub) {
    if (!sub) return;
    const key = nameKey(sub);
    const list = (dataCache.favoriteSubs || []).filter(Boolean);
    const idx = list.findIndex((s) => nameKey(s) === key);
    if (idx >= 0) list.splice(idx, 1);
    else list.push(sub);
    dataCache.favoriteSubs = list;
    ORR.setPrefs({ favoriteSubs: list });
    patchSrBar();
    hideHoverCard();
  }
  // kind: "subreddits" or "users" (the Options page's filter lists).
  function isFiltered(kind, name) {
    const key = String(name || "").toLowerCase();
    return ((dataCache.filters && dataCache.filters[kind]) || []).some((s) => s && s.toLowerCase() === key);
  }
  function toggleFilter(kind, name, quiet) {
    if (!name) return;
    const key = name.toLowerCase();
    if (!dataCache.filters) dataCache.filters = { subreddits: [], users: [], domains: [], keywords: [], flairs: [], highlights: [] };
    const list = (dataCache.filters[kind] || []).filter(Boolean);
    const idx = list.findIndex((s) => s.toLowerCase() === key);
    const nowFiltered = idx < 0;
    if (nowFiltered) list.push(name);
    else list.splice(idx, 1);
    dataCache.filters[kind] = list;
    ORR.setPrefs({ filters: dataCache.filters });
    applyFilters(document);
    refreshQaTitles(kind, name);
    hideHoverCard();
    if (quiet) return;
    const label = (kind === "users" ? "u/" : "r/") + name;
    const where = document.querySelector(".commentarea") ? " in listings" : ""; // filters don't touch comments
    const msg = nowFiltered
      ? `${label} is filtered — ${kind === "users" ? "their" : "its"} posts are hidden${where}.`
      : `${label} is no longer filtered.`;
    showToast(msg, () => toggleFilter(kind, name, true));
  }

  let toastTimer = null;
  function showToast(text, onUndo) {
    let t = document.getElementById("orr-toast");
    if (!t) {
      t = document.createElement("div");
      t.id = "orr-toast";
      t.setAttribute("role", "status");
      t.setAttribute("aria-live", "polite");
      document.body.appendChild(t);
    }
    t.textContent = text;
    if (onUndo) {
      const u = document.createElement("a");
      u.href = "#";
      u.textContent = "undo";
      u.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        hideToast();
        onUndo();
      });
      t.appendChild(u);
    }
    clearTimeout(toastTimer);
    toastTimer = setTimeout(hideToast, 8000);
  }
  function hideToast() {
    clearTimeout(toastTimer);
    const t = document.getElementById("orr-toast");
    if (t) t.remove();
  }

  // Small icons after a tagline's "to r/sub" and author links: filter the sub or
  // user (listing posts only — filters don't apply to comments or to the post
  // a comments page is about), and tag the user.
  const SVG_NS = "http://www.w3.org/2000/svg";
  function blockIcon() {
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", "0 0 16 16");
    svg.setAttribute("aria-hidden", "true");
    const c = document.createElementNS(SVG_NS, "circle");
    [["cx", "8"], ["cy", "8"], ["r", "6.5"], ["fill", "none"], ["stroke", "currentColor"], ["stroke-width", "2"]].forEach(([k, v]) => c.setAttribute(k, v));
    const l = document.createElementNS(SVG_NS, "line");
    [["x1", "3.4"], ["y1", "3.4"], ["x2", "12.6"], ["y2", "12.6"], ["stroke", "currentColor"], ["stroke-width", "2"]].forEach(([k, v]) => l.setAttribute(k, v));
    svg.append(c, l);
    return svg;
  }
  // A luggage-tag outline (SVG, like blockIcon, so it looks the same on every OS — an
  // emoji renders differently everywhere).
  function tagIcon() {
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", "0 0 16 16");
    svg.setAttribute("aria-hidden", "true");
    const p = document.createElementNS(SVG_NS, "path");
    [["d", "M1.5 2.5v5l7 7 6-6-7-7h-5z"], ["fill", "none"], ["stroke", "currentColor"], ["stroke-width", "1.6"], ["stroke-linejoin", "round"]].forEach(([k, v]) => p.setAttribute(k, v));
    const h = document.createElementNS(SVG_NS, "circle");
    [["cx", "5"], ["cy", "6"], ["r", "1.3"], ["fill", "currentColor"]].forEach(([k, v]) => h.setAttribute(k, v));
    svg.append(p, h);
    return svg;
  }
  function qaTitle(action, kind, name) {
    if (action === "tag") return `Tag u/${name}: add a label shown next to their name`;
    const label = (kind === "users" ? "u/" : "r/") + name;
    const whose = kind === "users" ? "their" : "its";
    return isFiltered(kind, name)
      ? `Unfilter ${label}: show ${whose} posts in your listings again`
      : `Filter ${label}: hide ${whose} posts from your listings (undo in Options → Filters)`;
  }
  function qaLink(action, kind, name) {
    const a = document.createElement("a");
    a.href = "#";
    a.className = "orr-qa";
    a.setAttribute("role", "button");
    a.dataset.qa = action;
    a.dataset.qaKind = kind;
    a.dataset.qaName = name;
    a.title = qaTitle(action, kind, name);
    a.setAttribute("aria-label", a.title);
    a.appendChild(action === "filter" ? blockIcon() : tagIcon());
    return a;
  }
  // After a filter toggle, update the tooltip on every filter icon for that name.
  function refreshQaTitles(kind, name) {
    const key = name.toLowerCase();
    document.querySelectorAll('a.orr-qa[data-qa="filter"]').forEach((a) => {
      if (a.dataset.qaKind !== kind || (a.dataset.qaName || "").toLowerCase() !== key) return;
      a.title = qaTitle("filter", kind, name);
      a.setAttribute("aria-label", a.title);
    });
  }
  function addQuickActions(scope) {
    const root = scope && scope.querySelectorAll ? scope : document;
    const onComments = !!document.querySelector(".commentarea");
    const ur = ORR.isUserRoute(location);
    const profileUser = ur ? ur.name.toLowerCase() : "";
    root.querySelectorAll(".tagline a.author, .tagline a.subreddit").forEach((a) => {
      if (a.dataset.orrQa) return;
      a.dataset.orrQa = "1";
      const isSub = a.classList.contains("subreddit");
      const m = (isSub ? /^\/r\/([^/?#+]+)/ : /\/user\/([^/?#]+)/).exec(a.getAttribute("href") || "");
      if (!m || m[1].charAt(0) === "[") return; // [deleted]
      const name = m[1];
      const filterable = !onComments && !!a.closest(".thing.link");
      const out = [];
      if (isSub) {
        if (filterable) out.push(qaLink("filter", "subreddits", name));
      } else {
        if (filterable && name.toLowerCase() !== profileUser) out.push(qaLink("filter", "users", name));
        out.push(qaLink("tag", "users", name));
      }
      let at = a.nextElementSibling && a.nextElementSibling.classList.contains("orr-usertag") ? a.nextElementSibling : a;
      out.forEach((el) => { at.insertAdjacentElement("afterend", el); at = el; });
    });
  }

  // ---- filters + highlights ----
  function compileRegexes(list) {
    return (list || []).map((k) => {
      if (!k) return null;
      const m = /^\/(.+)\/([a-z]*)$/i.exec(k); // /pattern/flags → real regex
      if (m && /^[dgimsuvy]*$/i.test(m[2])) {
        // Reject nested quantifiers (catastrophic backtracking / ReDoS) → treat literally.
        if (/\([^)]*[+*][^)]*\)[+*?]/.test(m[1])) return { plain: k.toLowerCase() };
        try {
          let flags = m[2].replace(/[gy]/gi, ""); // g/y carry lastIndex state → drop them
          if (flags.indexOf("i") < 0) flags += "i";
          return new RegExp(m[1], flags);
        } catch (e) { return { plain: k.toLowerCase() }; } // bad regex → literal, don't drop
      }
      return { plain: k.toLowerCase() }; // plain substring (may contain slashes)
    }).filter(Boolean);
  }
  function matchAny(compiled, text) {
    const lower = text.toLowerCase();
    return compiled.some((c) => (c.plain != null ? lower.indexOf(c.plain) >= 0 : c.test(text)));
  }
  function applyFilters(scope) {
    // Never filter on a comments page — the single #siteTable .thing.link is the
    // post the user deliberately opened; hiding it (and a "1 hidden" banner) is wrong.
    // Nor on the "saved" page: you picked those posts yourself ("Hide posts you've read" would
    // hide each one you had read, i.e. most of them).
    if (document.querySelector(".commentarea, .orr-saved-page")) { const b = document.getElementById("orr-filtered-bar"); if (b) b.remove(); return; }
    const f = dataCache.filters || {};
    const kw = compileRegexes(f.keywords);
    const hl = compileRegexes(f.highlights);
    const now = Math.floor(nowMsNow() / 1000);
    const root = scope && scope.querySelectorAll ? scope : document;
    const types = Array.isArray(f.postTypes) && f.postTypes.length ? f.postTypes : null; // types to HIDE
    root.querySelectorAll("#siteTable .thing.link").forEach((p) => {
      const sub = (p.getAttribute("data-subreddit") || "").toLowerCase();
      const author = (p.getAttribute("data-author") || "").toLowerCase();
      const domain = (p.getAttribute("data-domain") || "").toLowerCase();
      const flair = (p.getAttribute("data-flair") || "").toLowerCase();
      const titleEl = p.querySelector(".title a");
      const title = titleEl ? titleEl.textContent : "";
      const score = parseInt(p.getAttribute("data-score") || "", 10);
      const created = parseInt(p.getAttribute("data-created") || "0", 10);
      const nsfw = p.getAttribute("data-nsfw") === "true";
      const promoted = p.getAttribute("data-promoted") === "true";
      const ptype = p.getAttribute("data-ptype") || "";
      const crosspost = p.getAttribute("data-crosspost") === "true";
      // A read post with new comments since your visit is kept (issue #16).
      const read = p.classList.contains("orr-visited") && !p.classList.contains("orr-has-new");
      // Seen in a listing before this visit to it (issue #16: "Hide posts you've seen"; see watchSeen)
      const seenAt = hideSeenOn && seenCut ? Number((dataCache.seenPosts || {})[p.getAttribute("data-fullname")]) || 0 : 0;
      const seenBefore = seenAt > 0 && seenAt < seenCut && !p.classList.contains("orr-has-new");
      const filtered =
        (f.subreddits || []).some((s) => s && s.toLowerCase() === sub) ||
        (f.users || []).some((u) => u && u.toLowerCase() === author) ||
        (f.domains || []).some((d) => d && domain.indexOf(d.toLowerCase()) >= 0) ||
        (f.flairs || []).some((fl) => fl && flair.indexOf(fl.toLowerCase()) >= 0) ||
        (kw.length && matchAny(kw, title)) ||
        (promoted && f.hidePromoted) ||
        (nsfw && f.hideNsfw) ||
        (types && types.indexOf(ptype) >= 0) ||
        (crosspost && f.hideCrossposts) ||
        (f.minScore != null && !isNaN(score) && score < f.minScore) ||
        (f.maxAgeHours != null && created && (now - created) > f.maxAgeHours * 3600) ||
        (hideReadOn && read);
      const hide = filtered || seenBefore;
      p.classList.toggle("orr-filtered", hide);
      p.classList.toggle("orr-seen-hidden", !filtered && seenBefore); // (for the banner's wording)
      p.classList.toggle("orr-highlight", !hide && hl.length > 0 && matchAny(hl, title));
    });
    updateFilteredBanner();
    expandImagesPass(); // ("show images" on: posts a filter change brought back open too)
  }

  // "N posts hidden — show" banner above the listing, so filters aren't silent.
  function updateFilteredBanner() {
    const st = document.getElementById("siteTable");
    if (!st || !st.parentNode) return;
    const n = st.querySelectorAll(".thing.link.orr-filtered").length;
    const seen = st.querySelectorAll(".thing.link.orr-filtered.orr-seen-hidden").length;
    let bar = document.getElementById("orr-filtered-bar");
    if (!n) { if (bar) bar.remove(); st.classList.remove("orr-reveal-filtered"); return; }
    const revealing = st.classList.contains("orr-reveal-filtered");
    if (!bar) {
      bar = document.createElement("div");
      bar.id = "orr-filtered-bar";
      st.parentNode.insertBefore(bar, st);
    }
    const what = !seen ? `${n} post${n === 1 ? "" : "s"} hidden by your filters`
      : seen === n ? `${n} post${n === 1 ? " you've seen is" : "s you've seen are"} hidden`
      : `${n} posts hidden (${n - seen} by your filters, ${seen} you've seen)`;
    bar.innerHTML = `${what} — ` +
      `<a href="#" class="orr-filtered-toggle">${revealing ? "re-hide" : "show"}</a>`;
  }

  // ---- new comments since last visit ----
  let curThreadLast = 0; // last-visit time for the open thread, for flagging late-loaded comments
  let lastCommentsPathname = null; // set by loadComments; loadPage clears it on navigating elsewhere
  let commentsResortInPlace = false; // read by markNewComments(): true when this render is just a sort-order change on the same thread, not a fresh visit
  function flagNewComments(scope) {
    if (!curThreadLast) return;
    const root = scope && scope.querySelectorAll ? scope : document;
    root.querySelectorAll(".thing.comment:not(.orr-new)").forEach((c) => {
      if (parseInt(c.getAttribute("data-created") || "0", 10) > curThreadLast) c.classList.add("orr-new");
    });
  }
  function markNewComments() {
    const area = document.querySelector(".commentarea");
    if (!area) return;
    const post = document.querySelector("#siteTable .thing.link");
    const t3 = post ? post.getAttribute("data-fullname") : null;
    if (!t3) return;
    // Only recompute the baseline on a genuine (non-resort) visit. A resort
    // re-running this same function must NOT re-read dataCache.threadVisits —
    // this very visit's own write below (a few lines down) already landed in
    // there, so re-reading it on the resort would silently swap in "the
    // baseline this visit just created" instead of "the baseline as it stood
    // before this visit started," making anything correctly flagged new on
    // the first render stop being flagged the moment you change sort.
    //
    // Nor within the same visit to the thread (see startVisit): coming Back from a link in
    // its comments reloads the page, and by then the record below holds this visit's own
    // start, which would make everything look read. The baseline the visit started with
    // stays on its history entry.
    if (inVisit("orrThreads", t3)) curThreadLast = visitsOf("orrThreads")[t3] || 0;
    else if (!commentsResortInPlace) {
      const rec = dataCache.threadVisits[t3];
      curThreadLast = typeof rec === "number" ? rec : (rec && rec.t) || 0; // old (number) or new ({t,c})
      startVisit("orrThreads", t3, curThreadLast);
    }
    if (curThreadLast) {
      flagNewComments(document);
      area.classList.add("orr-visited-before"); // prior-visit info exists → read/unread is meaningful
    }
    applyReadFolding(); // grey + fold read threads (opt-in) before we overwrite the record
    // Just re-sorting the same open thread isn't a new visit — leave the read
    // timestamp (and the new/read split it drives) alone. Otherwise every
    // sort-order change would immediately "catch up" curThreadLast to now,
    // flagging everything as read and folding it all away.
    if (commentsResortInPlace) return;
    // Record this visit: timestamp + current comment count (powers the listing "N new" badge),
    // and where the thread is (p: see threadPathOf), for the "read" page's checks.
    const count = parseInt(post.getAttribute("data-comments") || "0", 10);
    const rec = { t: Math.floor(nowMsNow() / 1000), c: count };
    const p = threadPathKey(t3, post.getAttribute("data-permalink"));
    if (p) rec.p = p;
    putRecord("threadVisits", t3, rec, THREAD_VISITS_CAP); // (logged out: this session only)
    noteSavedCount(t3, count, true); // (a post you saved: read up to here)
  }
  // A thread's full address from its threadVisits record: p is "<subreddit>/<title slug>".
  // Reddit answers the short /comments/<id>/ with a redirect to the full address, and counts the
  // redirect against its rate limit like a page (2 units each, of 275 per 10 minutes logged
  // out); a wrong or missing slug gets a page that only redirects by script. So the full address
  // halves what a check costs. (A record from before p uses the short one, until a check
  // answers: then it gets its p, see addThreadPaths.)
  function threadPathKey(t3, permalink) { // a thread's permalink → its p, or null
    const m = new RegExp("^/r/([A-Za-z0-9_]+)/comments/" + t3.slice(3) + "/([^/?#]+)/").exec(permalink || "");
    return m ? m[1] + "/" + m[2] : null;
  }
  function threadPathOf(t3, rec) {
    const m = rec && typeof rec.p === "string" && /^([A-Za-z0-9_]+)\/([^/?#]+)$/.exec(rec.p);
    return m ? "/r/" + m[1] + "/comments/" + t3.slice(3) + "/" + m[2] + "/" : "/comments/" + t3.slice(3) + "/";
  }

  // Grey read comments and fold — at the HIGHEST level of each all-read subtree —
  // comment branches with nothing new since your last visit. Opt-in (foldReadComments)
  // and only when we have prior-visit info.
  function childComments(childWrap) {
    return Array.prototype.filter.call(childWrap.children, (el) => el.classList && el.classList.contains("comment"));
  }
  function foldReadSubtrees(topLevel) {
    // Bottom-up: mark every comment whose subtree contains a new comment (O(n)).
    const hasNew = new WeakSet();
    function mark(c) {
      let has = c.classList.contains("orr-new");
      const child = c.querySelector(":scope > .child");
      if (child) childComments(child).forEach((cc) => { if (mark(cc)) has = true; });
      if (has) hasNew.add(c);
      return has;
    }
    topLevel.forEach(mark);
    // Top-down: fold the highest all-read node in each branch; descend past nodes
    // that contain something new so their all-read sub-branches still fold.
    (function fold(list) {
      list.forEach((c) => {
        const collapsed = c.classList.contains("collapsed"); // already collapsed (user/prior/bot) → leave it
        if (!hasNew.has(c)) { if (!collapsed) { collapseThing(c, true); c.setAttribute("data-orr-readfold", "1"); } }
        // descend even into a collapsed one: expanding it later shouldn't reveal unfolded read branches
        else { const child = c.querySelector(":scope > .child"); if (child) fold(childComments(child)); }
      });
    })(topLevel);
  }
  // Comments added after the first render ("load more comments", "continue this
  // thread") get the same folding: each newly added all-read branch folds at its
  // top. Only the highest added nodes are passed in, so a read reply doesn't get
  // folded again inside its (folded) newly added parent. Run after flagNewComments.
  // Like the first render, fold only where a branch with something new forks off
  // into read replies (or at the top level): under a read comment, its whole branch
  // is folded higher up already — or the reader opened it, and then more replies
  // loaded into it show open like the ones already there.
  function foldLoadedComments(nodes) {
    const area = document.querySelector(".commentarea");
    if (!area || !area.classList.contains("orr-foldread")) return;
    const added = new Set(nodes.filter((n) => n && n.classList && n.classList.contains("comment")));
    const roots = Array.from(added).filter((n) => {
      const p = n.parentElement && n.parentElement.closest(".thing.comment");
      if (p && added.has(p)) return false;
      return !p || p.classList.contains("orr-new") || !!p.querySelector(".thing.comment.orr-new");
    });
    if (roots.length) foldReadSubtrees(roots);
  }
  function applyReadFolding() {
    const area = document.querySelector(".commentarea");
    if (!area || !foldReadCommentsOn || !area.classList.contains("orr-visited-before")) return;
    area.classList.add("orr-foldread"); // CSS greys .thing.comment:not(.orr-new) and clamps read bodies
    foldReadSubtrees(topComments());
    clampReadBodies(); // add the "click to expand" affordance to long, visible read bodies
  }
  // Add the expand affordance (.orr-clamped) to read bodies that overflow the clamp.
  // Read bodies are clamped by CSS whenever visible; the click-to-expand handler works
  // on ANY read body, so this is only the visual hint. Re-run when bodies become newly
  // visible (a thread expands, load-more appends); idempotent via :not(.orr-clamped).
  function clampReadBodies() {
    const area = document.querySelector(".commentarea");
    if (!area || !area.classList.contains("orr-foldread")) return;
    const over = [];
    area.querySelectorAll(".thing.comment:not(.orr-new):not(.orr-read-open):not(.orr-clamped) > .entry > .usertext-body").forEach((b) => {
      if (b.offsetParent !== null && b.scrollHeight > b.clientHeight + 4) { const c = b.parentElement.parentElement; if (c) over.push(c); }
    });
    over.forEach((c) => c.classList.add("orr-clamped"));
  }
  function unfoldReadComments() {
    const area = document.querySelector(".commentarea");
    if (area) area.classList.remove("orr-foldread"); // un-grey / un-clamp
    document.querySelectorAll(".thing.comment[data-orr-readfold]").forEach((t) => {
      t.removeAttribute("data-orr-readfold");
      collapseThing(t, false); // re-expand only the threads we auto-folded
    });
    document.querySelectorAll(".thing.comment.orr-clamped, .thing.comment.orr-read-open").forEach((c) => c.classList.remove("orr-clamped", "orr-read-open"));
  }

  // Forget this thread's visit record — the next markNewComments() pass (e.g.
  // after a reload) will treat it as never-visited, same as a real first visit.
  // Also undoes the current page's new/read split live, without a reload.
  //
  // Also clears visitedPosts (the separate "have I opened this post at all"
  // tracker rememberVisit() writes): leaving that behind was a real bug, not
  // just an incompleteness — with threadVisits gone, markThreadNew() no longer
  // has a comment-count baseline, so a post can't be flagged orr-has-new
  // either, which removes the one thing that normally keeps a visited-but-
  // updated post from being caught by "hide read posts" (applyFilters' `read
  // = orr-visited && !orr-has-new`). Without also clearing visitedPosts, the
  // post would still read as visited and, missing that protection, get hidden
  // outright — exactly backwards from what "mark unread" should do.
  function markThreadUnread() {
    const post = document.querySelector("#siteTable .thing.link[data-fullname]");
    const t3 = post && post.getAttribute("data-fullname");
    if (!t3) return;
    let changed = false;
    if (dataCache.threadVisits[t3]) { putRecord("threadVisits", t3); changed = true; }
    if (dataCache.visitedPosts && dataCache.visitedPosts[t3]) { putRecord("visitedPosts", t3); changed = true; }
    if (!changed) return;
    curThreadLast = 0;
    startVisit("orrThreads", t3, 0); // (and Back to this page in the same visit stays unread)
    const area = document.querySelector(".commentarea");
    if (area) area.classList.remove("orr-visited-before");
    document.querySelectorAll(".thing.comment.orr-new").forEach((c) => c.classList.remove("orr-new"));
    unfoldReadComments();
  }

  // Listing pass: show "N new" on posts whose comment count grew since your last visit.
  // A row can say what to compare with itself (the saved page's: data-orr-seen, the count when
  // you last read it), and that the count it has is an old one (data-orr-stale: seen earlier,
  // not asked again since): then it just says "new comments", without a number.
  function markThreadNew(scope) {
    if (document.querySelector(".commentarea")) return; // listings only — never badge the opened post
    const root = scope && scope.querySelectorAll ? scope : document;
    const onSaved = !!document.querySelector(".orr-saved-page");
    const sel = "#siteTable .thing.link[data-fullname]";
    (root.matches && root.matches(sel) ? [root] : root.querySelectorAll(sel)).forEach((p) => { // (or just one row)
      const t3 = p.getAttribute("data-fullname");
      const rec = dataCache.threadVisits[t3];
      const own = p.getAttribute("data-orr-seen");
      const seen = own != null ? parseInt(own, 10) : rec && typeof rec === "object" ? rec.c : null; // count at last visit (new format only)
      const cur = parseInt(p.getAttribute("data-comments") || "0", 10);
      if (!onSaved) noteSavedCount(t3, cur); // (a saved post in a listing: today's count, for free)
      const n = seen != null ? cur - seen : 0;
      p.classList.toggle("orr-has-new", n > 0);
      let li = p.querySelector(".orr-newcount-li");
      if (n > 0) {
        const commentsLi = p.querySelector(".entry .flat-list.buttons li.first");
        const link = commentsLi && commentsLi.querySelector("a.comments");
        if (!li && commentsLi) {
          li = document.createElement("li");
          li.className = "orr-newcount-li";
          const a = document.createElement("a");
          a.className = "orr-newcount";
          a.setAttribute("href", link ? link.getAttribute("href") : "#");
          li.appendChild(a);
          commentsLi.insertAdjacentElement("afterend", li);
        }
        if (li) li.querySelector("a").textContent = p.hasAttribute("data-orr-stale") ? "new comments" : n + " new";
      } else if (li) {
        li.remove();
      }
    });
  }

  // ---- persist visited posts + collapsed comments ----
  function postKey() {
    const post = document.querySelector("#siteTable .thing.link");
    return post ? post.getAttribute("data-fullname") : null;
  }
  function rememberVisit() {
    const k = postKey();
    if (!k) return;
    if (!dataCache.visitedPosts) dataCache.visitedPosts = {};
    if (!dataCache.visitedPosts[k]) putRecord("visitedPosts", k, Math.floor(nowMsNow() / 1000), 3000);
  }
  function markVisited(scope) {
    const set = dataCache.visitedPosts || {};
    const root = scope && scope.querySelectorAll ? scope : document;
    root.querySelectorAll("#siteTable .thing.link").forEach((p) => {
      if (set[p.getAttribute("data-fullname")]) p.classList.add("orr-visited");
    });
  }
  // ---- posts you've seen in a listing: "Hide posts you've seen" (issue #16) ----
  // A post counts as seen once at least half of it (half the screen, for a tall one) has been on
  // screen for a second in a listing, in a tab you're looking at. Noted (seenPosts: when first
  // seen) only while the option is on, a few at a time. applyFilters hides the ones seen before
  // this visit to the listing started (seenCut, see loadListing).
  const SEEN_MS = 1000, SEEN_CAP = 5000;
  let seenCut = 0; // when this visit to the listing started (unix s); 0: not on a listing
  let seenObs = null, seenPending = {}, seenFlushTimer = null;
  const seenTimers = new Map();
  function watchSeen(scope) {
    if (!hideSeenOn || !seenCut || typeof IntersectionObserver === "undefined") return;
    if (!seenObs) {
      seenObs = new IntersectionObserver((entries) => entries.forEach((e) => {
        const p = e.target;
        const half = !document.hidden && e.isIntersecting &&
          e.intersectionRect.height >= Math.min(e.boundingClientRect.height, window.innerHeight) / 2;
        if (half && !seenTimers.has(p)) seenTimers.set(p, setTimeout(() => { seenTimers.delete(p); markSeen(p); }, SEEN_MS));
        else if (!half && seenTimers.has(p)) { clearTimeout(seenTimers.get(p)); seenTimers.delete(p); }
      }), { threshold: [0, 0.1, 0.25, 0.5, 0.75, 1] });
      // (a tab you come back to: what's on screen now counts; the observer won't say it again)
      document.addEventListener("visibilitychange", () => {
        if (document.hidden) { seenTimers.forEach((t) => clearTimeout(t)); seenTimers.clear(); return; }
        document.querySelectorAll("#siteTable > .thing.link[data-orr-seen-watch]").forEach((p) => {
          if ((dataCache.seenPosts || {})[p.getAttribute("data-fullname")]) return;
          seenObs.unobserve(p);
          seenObs.observe(p);
        });
      });
      window.addEventListener("pagehide", flushSeen);
    }
    const root = scope && scope.querySelectorAll ? scope : document;
    root.querySelectorAll("#siteTable > .thing.link[data-fullname]").forEach((p) => {
      if (p.hasAttribute("data-orr-seen-watch")) return;
      p.setAttribute("data-orr-seen-watch", "");
      seenObs.observe(p);
    });
  }
  function markSeen(p) {
    if (seenObs) seenObs.unobserve(p);
    if (!p.isConnected || document.hidden || !hideSeenOn || !seenCut) return;
    const id = p.getAttribute("data-fullname");
    if (!/^t3_[a-z0-9]+$/i.test(id || "") || (dataCache.seenPosts || {})[id] || seenPending[id]) return; // (first seen stays)
    seenPending[id] = Math.floor(nowMsNow() / 1000);
    if (!seenFlushTimer) seenFlushTimer = setTimeout(flushSeen, 2000);
  }
  function flushSeen() {
    clearTimeout(seenFlushTimer);
    seenFlushTimer = null;
    const batch = seenPending;
    seenPending = {};
    putRecords("seenPosts", batch, SEEN_CAP); // (logged out: this session only, unless kept)
  }

  // collapsedComments[t3]: { t: when last changed (unix s, for the cap), ids: the comments you
  // folded }. Before v3.17.53 just the ids (no time: those go first when the cap is reached).
  function collapsedIds(v) {
    const ids = Array.isArray(v) ? v : v && Array.isArray(v.ids) ? v.ids : [];
    return ids.filter((x) => typeof x === "string");
  }
  function persistCollapse(thing, collapsed) {
    const k = postKey();
    const id = thing.getAttribute("data-fullname");
    if (!k || !id) return;
    if (!dataCache.collapsedComments) dataCache.collapsedComments = {};
    let arr = collapsedIds(dataCache.collapsedComments[k]);
    if (collapsed) { if (arr.indexOf(id) < 0) arr = arr.concat(id); }
    else arr = arr.filter((x) => x !== id);
    putRecord("collapsedComments", k, arr.length ? { t: Math.floor(nowMsNow() / 1000), ids: arr } : undefined, 400);
  }
  function applyCollapsedState() {
    const k = postKey();
    if (!k || !dataCache.collapsedComments) return;
    const arr = collapsedIds(dataCache.collapsedComments[k]);
    if (!arr.length) return;
    arr.forEach((id) => {
      const thing = document.getElementById("thing_" + id);
      if (thing && thing.classList.contains("comment") && !thing.classList.contains("collapsed")) {
        thing.classList.add("collapsed");
        const ex = thing.querySelector(":scope > .entry .expand");
        if (ex) { ex.innerHTML = "[+]"; ex.setAttribute("aria-expanded", "false"); ex.setAttribute("aria-label", "expand comment"); }
      }
    });
  }

  // ---- reddit preview images whose signed URL expired → refetch a fresh one ----
  let previewJsonPromise = null; // shared across images so we fetch the page JSON once
  // → Promise<bool>: was a fresh URL found (and put in)? (Logged out the page's .json is
  // blocked, so a picture Reddit's CDN has lost — a 404 — stays lost.)
  function refreshPreviewUrl(img) {
    if (img.dataset.orrRefetched) return Promise.resolve(false);
    img.dataset.orrRefetched = "1";
    let path;
    try { path = new URL(img.getAttribute("src") || img.src, location.origin).pathname; } catch (e) { return Promise.resolve(false); }
    if (!previewJsonPromise) {
      const jsonUrl = location.origin + location.pathname.replace(/\/$/, "") + "/.json?raw_json=1";
      previewJsonPromise = redditFetch(jsonUrl)
        .then((res) => (res.ok ? res.text() : ""))
        .catch(() => "");
      setTimeout(() => { previewJsonPromise = null; }, 30000); // allow a fresh fetch later
    }
    return previewJsonPromise.then((text) => {
      if (!text) return false;
      const fresh = (text.match(/https?:\/\/(?:external-)?preview\.redd\.it\/[^"\s\\]+/g) || [])
        .map((u) => u.replace(/\\\//g, "/").replace(/\\u0026/gi, "&").replace(/&amp;/g, "&"))
        .find((u) => { try { return new URL(u).pathname === path; } catch (e) { return false; } });
      if (!fresh || !img.isConnected || fresh === img.src) return false;
      img.src = fresh;
      return true;
    });
  }
  // A listing thumbnail whose picture won't load (Reddit's CDN answers 404 for some link
  // previews): old reddit's plain link icon in its place, not an empty 70px gap.
  function brokenThumb(img) {
    const a = img.parentElement;
    if (!a || !a.matches || !a.matches(".thing.link > a.thumbnail") || !img.isConnected) return;
    const thing = a.closest(".thing.link");
    a.classList.add(thing && thing.getAttribute("data-ptype") === "text" ? "self" : "default");
    img.remove();
  }

  // ---- keyboard-shortcuts help overlay ----
  // Remappable keyboard actions: default key + label. User overrides live in
  // dataCache.keyBindings (action -> key), edited on the Options page.
  const KEY_ACTIONS = {
    next:        { def: "j", label: "next item" },
    prev:        { def: "k", label: "previous item" },
    open:        { def: "o", label: "open selected item (or Enter)" },
    expand:      { def: "x", label: "expand media / collapse comment" },
    comments:    { def: "c", label: "open comments (on a listing)" },
    goto:        { def: "g", label: "go to subreddit (quick switcher)" },
    nextNew:     { def: "n", label: "next new comment (since last visit); loads more of the thread to find one (Esc stops)" },
    prevNew:     { def: "p", label: "previous new comment" },
    collapseTop: { def: "[", label: "collapse / expand all top-level threads" },
    focusThread: { def: "]", label: "collapse other threads (focus this one)" },
    upvote:      { def: "a", label: "upvote (logged in)" },
    downvote:    { def: "z", label: "downvote (logged in)" },
    reply:       { def: "r", label: "reply / write a comment (logged in)" },
    save:        { def: "s", label: "save / unsave (logged in)" },
    hide:        { def: "h", label: "hide / unhide the post (logged in)" },
    help:        { def: "?", label: "toggle this help" },
  };
  const KEY_ACTION_ORDER = ["next", "prev", "open", "expand", "comments", "goto", "nextNew", "prevNew", "collapseTop", "focusThread",
    "upvote", "downvote", "reply", "save", "hide", "help"];
  function keyForAction(name) {
    const kb = (dataCache && dataCache.keyBindings) || {};
    return kb[name] || (KEY_ACTIONS[name] && KEY_ACTIONS[name].def);
  }
  // Your own bindings win over defaults (so a newer default like "a" can't take a key
  // you'd already given to something else).
  function keyToActionMap() {
    const kb = (dataCache && dataCache.keyBindings) || {};
    const m = {};
    KEY_ACTION_ORDER.forEach((name) => { if (!kb[name] && KEY_ACTIONS[name].def) m[KEY_ACTIONS[name].def] = name; });
    KEY_ACTION_ORDER.forEach((name) => { if (kb[name]) m[kb[name]] = name; });
    return m;
  }
  function runKeyAction(name) {
    switch (name) {
      case "next": kbSelect(kbIdx + 1); break;
      case "prev": kbSelect(kbIdx - 1); break;
      case "open": { const c = kbCurrent(); const a = c && c.querySelector(".title a, a.bylink"); if (a) a.click(); break; }
      case "expand": { const c = kbCurrent(); const btn = c && c.querySelector(".expando-button"); if (btn) btn.click(); else if (c && c.classList.contains("comment")) { const ex = c.querySelector(":scope > .entry .expand"); if (ex) ex.click(); } break; }
      case "comments": { const c = kbCurrent(); const a = c && c.querySelector("a.comments, a.bylink.comments"); if (a) a.click(); break; }
      case "goto": openQuickSwitch(); break;
      case "nextNew": nextNewComment(); break;
      case "prevNew": jumpComment(-1, newComments()); break;
      case "collapseTop": collapseAllTop(); break;
      case "focusThread": focusThread(); break;
      case "upvote": case "downvote": { const t = kbTarget(); if (t) vote(t, name === "upvote" ? 1 : -1); break; }
      case "save": { const t = kbTarget(); if (t) toggleSave(t); break; }
      case "hide": { const t = kbTarget(); if (t && t.classList.contains("link")) toggleHide(t); break; }
      case "reply": {
        const t = kbCurrent();
        if (t && t.classList.contains("comment")) openReply(t);
        else { const top = document.querySelector(".orr-topform textarea"); if (top) focusEditor(top.closest("form")); else if (!myName()) loginNudge("comment"); }
        break;
      }
      case "help": toggleHelp(); break;
    }
  }
  function buildShortcuts() {
    const key = (a) => { const k = keyForAction(a); return k === " " ? "Space" : k; };
    return KEY_ACTION_ORDER.map((a) => [key(a), KEY_ACTIONS[a].label])
      .concat([["← / →", "gallery / lightbox previous / next"], ["Esc", "close popups / lightbox"]]);
  }
  let helpPrevFocus = null;
  function toggleHelp() {
    if (document.getElementById("orr-help")) { closeHelp(); return; }
    const ov = document.createElement("div");
    ov.id = "orr-help";
    ov.setAttribute("role", "dialog");
    ov.setAttribute("aria-modal", "true");
    ov.setAttribute("aria-label", "keyboard shortcuts");
    ov.tabIndex = -1;
    ov.innerHTML =
      '<div class="orr-help-box"><h2>Keyboard shortcuts</h2><table>' +
      buildShortcuts().map((s) => '<tr><td class="k">' + esc(s[0]) + "</td><td>" + esc(s[1]) + "</td></tr>").join("") +
      '</table><p class="orr-help-close">press <b>?</b> or <b>Esc</b> to close · remap keys in Options</p></div>';
    ov.addEventListener("click", (e) => { if (e.target === ov) closeHelp(); });
    document.body.appendChild(ov);
    helpPrevFocus = document.activeElement;
    ov.focus();
  }
  function closeHelp() {
    const ov = document.getElementById("orr-help");
    if (ov) ov.remove();
    if (helpPrevFocus && helpPrevFocus.focus) { try { helpPrevFocus.focus(); } catch (e) {} }
    helpPrevFocus = null;
  }

  // ---- hover cards ----
  let hoverTimer = null;
  function hideHoverCard() {
    const c = document.getElementById("orr-hovercard");
    if (c) c.style.display = "none";
  }
  function positionCard(card, anchor) {
    const r = anchor.getBoundingClientRect();
    card.style.left = Math.min(r.left, window.innerWidth - 340) + "px";
    card.style.top = Math.min(r.bottom + 4, window.innerHeight - 120) + "px";
  }
  // Preview a nested comment's parent inline (RES "show parent on hover").
  function showParentCard(pl) {
    const card = document.getElementById("orr-hovercard");
    if (!card) return;
    const c = pl.closest(".thing.comment");
    const p = c && parentOf(c);
    if (!p) return;
    const body = p.querySelector(":scope > .entry .usertext-body");
    const author = p.querySelector(":scope > .entry a.author");
    card.innerHTML =
      '<div style="font-weight:bold;margin-bottom:4px">' + (author ? esc(author.textContent) : "parent comment") + "</div>" +
      '<div class="orr-parentbody" style="max-height:200px;overflow:auto">' + (body ? body.innerHTML : "(parent)") + "</div>";
    card.style.display = "block";
    positionCard(card, pl);
  }
  async function showHoverCard(anchor) {
    const card = document.getElementById("orr-hovercard");
    if (!card) return;
    // Reddit's own markdown renderer can turn a bare "r/foo"/"u/foo" mention
    // (e.g. in a sidebar's "related subreddits") into an absolute URL rather
    // than a relative one — normalize through URL() so both match, same as
    // a hand-authored relative link would.
    let href;
    try {
      const u = new URL(anchor.getAttribute("href") || "", location.origin);
      if (u.origin !== location.origin) return; // not a reddit.com link
      href = u.pathname;
    } catch (e) {
      return;
    }
    const um = /^\/user\/([^/?#]+)\/?$/.exec(href);
    const sm = /^\/r\/([^/?#]+)\/?$/.exec(href);
    if (!um && !sm) return;
    if (sm && sm[1].indexOf("+") >= 0) { showComboCard(card, anchor, sm[1]); return; } // r/a+b: no about data
    const url = um
      ? location.origin + "/user/" + um[1] + "/about.json?raw_json=1"
      : location.origin + "/r/" + sm[1] + "/about.json?raw_json=1";
    // Logged out, about.json is blocked: Reddit's own small hover-card partials carry
    // the same basics (see hoverPartial); failing that, show the name + actions.
    const j = noJson() ? null : await fetchJsonCached(url);
    let d = j && j.data;
    if (!d && !noJson()) return;
    if (!d) {
      const h = await hoverPartial(um ? "user" : "sub", um ? um[1] : sm[1]);
      if (h && um) d = { name: h.name, link_karma: h.postKarma, comment_karma: h.commentKarma, created_utc: h.created };
      else if (h) d = { display_name: h.name, public_description: h.description, orr_weekly: h.weeklyVisitors };
    }
    let html;
    if (um) {
      const name = (d && d.name) || um[1];
      const stats = d
        ? (d.link_karma != null || d.comment_karma != null ? `<br>${formatNumber(d.link_karma)} post &middot; ${formatNumber(d.comment_karma)} comment karma` : "") +
          (d.created_utc ? `<br>cake day ${esc(new Date(d.created_utc * 1000).toISOString().slice(0, 10))}` : "")
        : "";
      html =
        `<b>u/${esc(name)}</b>${stats}` +
        `<br><span class="orr-tagbtn" data-tag-user="${esc(name)}">tag user</span>` +
        ` &middot; <span class="orr-filterbtn" data-filter-kind="users" data-filter-name="${esc(name)}">${isFiltered("users", name) ? "un-filter user" : "filter user"}</span>`;
    } else {
      const rail = d ? null : await fetchRail(sm[1]); // last resort (heavier partial)
      const subName = (d && d.display_name) || (rail && rail.name) || sm[1];
      const subKey = subName.toLowerCase();
      const isFav = (dataCache.favoriteSubs || []).some((s) => s && s.toLowerCase() === subKey);
      const visitors = d && d.orr_weekly != null ? d.orr_weekly : rail ? rail.weeklyVisitors : null;
      const count = d && d.subscribers != null ? `${formatNumber(d.subscribers)} subscribers`
        : visitors != null ? `${formatNumber(visitors)} weekly visitors` : "";
      const desc = (d && d.public_description) || (rail && rail.description) || "";
      html =
        `<b>r/${esc(subName)}</b>` + (count ? `<br>${count}` : "") +
        (desc ? `<br>${esc(desc.slice(0, 240))}` : "") +
        `<br><span class="orr-favbtn" data-fav-sub="${esc(subName)}">${isFav ? "remove from favorites" : "add to favorites"}</span>` +
        ` &middot; <span class="orr-filterbtn" data-filter-kind="subreddits" data-filter-name="${esc(subName)}">${isFiltered("subreddits", subName) ? "un-filter" : "filter this subreddit"}</span>` +
        defaultSortHtml(subName);
    }
    if (!anchor.isConnected || !anchor.matches(":hover")) return; // pointer left while fetching
    card.innerHTML = html;
    positionCard(card, anchor);
    card.style.display = "block";
  }
  // Combined listing (r/a+b): Reddit has no about data for it — name, favorites, default sort.
  function showComboCard(card, anchor, name) {
    const isFav = (dataCache.favoriteSubs || []).some((s) => s && nameKey(s) === nameKey(name));
    card.innerHTML =
      `<b>r/${esc(name)}</b><br>${esc(name.split("+").length)} subreddits combined` +
      `<br><span class="orr-favbtn" data-fav-sub="${esc(name)}">${isFav ? "remove from favorites" : "add to favorites"}</span>` +
      defaultSortHtml(name);
    positionCard(card, anchor);
    card.style.display = "block";
  }

  // ---- "make … the default sort" (per-subreddit prefs, Options → Per-subreddit preferences) ----
  // Only offered for the subreddit (or r/a+b) you're viewing: its current sort and
  // time range become that subreddit's default, applied when you open it fresh.
  function currentSubSort(sub) {
    const r = ORR.isListingRoute(location);
    if (!r || r.scope !== "sub" || !r.sub || r.sub.toLowerCase() !== String(sub).toLowerCase() || /^(all|popular)$/i.test(r.sub)) return null;
    const sort = r.sort || "hot";
    const t = sort === "top" || sort === "controversial" ? (new URL(location.href).searchParams.get("t") || "day") : null;
    return { sort, t };
  }
  function sortLabel(sort, t) {
    const time = t === "lastvisit" ? "since last visit" : t ? (TIMES.find(([v]) => v === t) || [t, t])[1] : "";
    return sort + (time ? " (" + time + ")" : "");
  }
  // A subreddit's name as a key (per-subreddit preferences, favorites, visits): lower case, and
  // for a combined r/a+b its names in alphabetical order. Reddit now sends a combined listing
  // to that order (r/technology+hardware → 301 → r/hardware+technology), so a rule written
  // "technology+hardware: sort=new" (Options' own example) stopped applying on its page, and a
  // favorite saved that way showed "add to favorites" there.
  function nameKey(sub) {
    const s = String(sub || "").toLowerCase();
    return s.indexOf("+") >= 0 ? s.split("+").filter(Boolean).sort().join("+") : s;
  }
  // The per-subreddit preferences for `sub`, whichever way round its rule is written.
  function subPrefOf(sub) {
    const all = dataCache.subPrefs || {};
    const k = nameKey(sub);
    if (Object.prototype.hasOwnProperty.call(all, k)) return all[k];
    const other = Object.keys(all).find((x) => nameKey(x) === k);
    return other ? all[other] : null;
  }
  function defaultSortHtml(sub) {
    const cur = currentSubSort(sub);
    if (!cur) return "";
    const sp = subPrefOf(sub) || {};
    const isDefault = (sp.sort || "hot") === cur.sort && (!cur.t || (sp.t || "day") === cur.t);
    const label = esc(sortLabel(cur.sort, cur.t));
    if (isDefault) return `<br><span class="orr-defsort-on">default sort: <b>${label}</b> &#10003;</span>`;
    return `<br><span class="orr-defsortbtn" data-sub="${esc(sub)}" data-sort="${esc(cur.sort)}" data-t="${esc(cur.t || "")}"` +
      ` title="Open r/${esc(sub)} sorted like this from now on (when you go to it directly)">make <b>${label}</b> the default sort</span>`;
  }
  function setDefaultSort(sub, sort, t, quiet) {
    const key = nameKey(sub);
    const all = Object.assign({}, dataCache.subPrefs || {});
    const prev = subPrefOf(sub) ? Object.assign({}, subPrefOf(sub)) : null;
    Object.keys(all).forEach((x) => { if (nameKey(x) === key) delete all[x]; }); // (the rule written the other way round: replaced)
    const sp = Object.assign({}, prev || {});
    if (sort === "hot") { delete sp.sort; delete sp.t; } // hot is the normal default
    else { sp.sort = sort; if (t) sp.t = t; else delete sp.t; }
    if (Object.keys(sp).length) all[key] = sp; else delete all[key];
    dataCache.subPrefs = all;
    ORR.setPrefs({ subPrefs: all });
    hideHoverCard();
    if (quiet) return;
    showToast("Default sort for r/" + sub + ": " + sortLabel(sort, t), () => {
      const back = Object.assign({}, dataCache.subPrefs || {});
      if (prev) back[key] = prev; else delete back[key];
      dataCache.subPrefs = back;
      ORR.setPrefs({ subPrefs: back });
    });
  }
  // Reddit's hover-card partials (~5-8 KB; work logged out). Values are read by their
  // visible labels ("Post karma", "Weekly visitors"…), the least fragile hook in them.
  function parseCount(t) {
    const m = /([\d.,]+)\s*([km])?/i.exec(String(t || ""));
    if (!m) return null;
    const n = parseFloat(m[1].replace(/,/g, ""));
    if (isNaN(n)) return null;
    return Math.round(n * (/k/i.test(m[2] || "") ? 1e3 : /m/i.test(m[2] || "") ? 1e6 : 1));
  }
  function labeledCount(doc, label) {
    const want = label.toLowerCase();
    for (const el of doc.querySelectorAll("div, span")) {
      if (el.children.length || el.textContent.trim().toLowerCase() !== want) continue;
      // the number sits in a sibling (or a sibling's child) of the label, a level or two up
      for (let p = el.parentElement, i = 0; p && i < 3; p = p.parentElement, i++) {
        const fn = p.querySelector("faceplate-number[number]");
        if (fn) return parseCount(fn.getAttribute("number"));
        const s = Array.from(p.querySelectorAll("span")).find((x) => !x.children.length && /^[\d.,]+\s*[km]?$/i.test(x.textContent.trim()));
        if (s) return parseCount(s.textContent);
      }
    }
    return null;
  }
  function userHoverFromHtml(doc) {
    const post = labeledCount(doc, "Post karma"), comment = labeledCount(doc, "Comment karma");
    if (post == null && comment == null) return null; // not a (visible) user
    const a = doc.querySelector("a[href^='/user/']");
    const m = a && /^\/user\/([^/?#]+)/.exec(a.getAttribute("href"));
    const t = doc.querySelector("time[datetime]");
    const ms = t ? Date.parse(t.getAttribute("datetime")) : NaN;
    return { name: m ? m[1] : "", postKarma: post, commentKarma: comment, created: isNaN(ms) ? 0 : ms / 1000 };
  }
  function subHoverFromHtml(doc) {
    const visitors = labeledCount(doc, "Weekly visitors");
    if (visitors == null) return null; // not a (visible) subreddit
    const a = doc.querySelector("a[href^='/r/']");
    const m = a && /^\/r\/([^/?#]+)/.exec(a.getAttribute("href"));
    const p = Array.from(doc.querySelectorAll("p")).find((x) => !x.closest("rpl-hovercard, article") && x.textContent.trim());
    return { name: m ? m[1] : "", description: p ? p.textContent.replace(/\s+/g, " ").trim() : "", weeklyVisitors: visitors, weeklyContributions: labeledCount(doc, "Weekly contributions") };
  }
  async function hoverPartial(kind, name) {
    const key = "hover:" + kind + ":" + String(name).toLowerCase();
    const hit = aboutCache.get(key);
    if (hit && Date.now() - hit.t < ABOUT_TTL) return hit.v;
    let v = null;
    try {
      const doc = await fetchHtmlDoc((kind === "user" ? "/svc/shreddit/user-hover-card/" : "/svc/shreddit/community-hover-card/") + encodeURIComponent(name));
      v = kind === "user" ? userHoverFromHtml(doc) : subHoverFromHtml(doc);
    } catch (e) {
      /* no data → name-only card */
    }
    aboutCache.set(key, { v, t: Date.now() });
    return v;
  }

  function fetchJsonCached(url) {
    if (enhanceCache.has(url)) return enhanceCache.get(url);
    const p = redditFetch(url)
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null);
    enhanceCache.set(url, p);
    return p;
  }

  // ---- pinch zoom: sideways scrolling pans the magnified view ----
  // Pinch-zoomed in (visualViewport.scale > 1), Chrome on Linux didn't pan the magnified view
  // with a touchpad's sideways swipe when the page itself has no sideways overflow (user
  // report: "nothing moves", pinch 4×) — while elsewhere the browser pans it fine. So on the
  // first sideways scroll after zooming in (and separately for Shift + scroll, like the
  // SideScroll extension), wait two frames: if the browser moved the view, leave it be; if
  // not, pan it ourselves from then on. Pages can't set the visual viewport's offset, but
  // asking a 1px marker just past its edge to scrollIntoView moves it. The wheel listener is
  // attached only while zoomed in.
  let pinchWheelOn = false;
  const pinchNative = { side: null, shift: null }; // does the browser pan the zoomed view itself? (null = not seen yet)
  let pinchProbe = null; // { kind, x0, sum } while finding out
  let pinchLastX = null; // where our last pan left the view (to notice the browser panning too)
  let pinchStill = null; // { kind, x, scale, n } — sideways scrolls in a row that left the view put
  // The page's own width: the viewport, or the body if it's wider (its min-width). Not
  // scrollWidth — our marker and scrollbar are absolutely positioned and would count.
  function pinchDocWidth() {
    return Math.max(document.documentElement.clientWidth, document.body ? document.body.offsetWidth : 0);
  }
  function panPinchView(dx) {
    const vv = window.visualViewport;
    if (!vv || !document.body) return false;
    const before = vv.pageLeft;
    // never past either side of the page (a marker beyond the right edge would widen the page
    // and the view would scroll on into empty space)
    const target = Math.max(0, Math.min(pinchDocWidth() - vv.width, before + dx));
    if (Math.abs(target - before) < 0.5) return false; // at the edge
    dx = target - before;
    const m = document.createElement("div");
    m.setAttribute("aria-hidden", "true");
    m.tabIndex = -1;
    m.style.cssText = "position:absolute;width:1px;height:1px;pointer-events:none;opacity:0;outline:none;margin:0;padding:0;";
    // (right: the marker's right edge lands at or just past the view's new right edge, but
    // never past the page's; left: its left edge at the view's new left edge)
    const x = dx > 0 ? Math.min(pinchDocWidth() - 1, Math.ceil(target + vv.width - 1)) : Math.floor(target);
    m.style.left = Math.max(0, x) + "px";
    m.style.top = Math.round(vv.pageTop + vv.height / 2) + "px";
    document.body.appendChild(m);
    try { m.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" }); } catch (e) { m.scrollIntoView(false); }
    if (Math.abs(vv.pageLeft - before) <= 0.5) {
      // didn't move: focusing an element also brings it into view (then give focus back)
      const prev = document.activeElement;
      try { m.focus(); } catch (e) { /* ignore */ }
      try { if (prev && prev.focus && prev !== document.body) prev.focus({ preventScroll: true }); else m.blur(); } catch (e) { /* ignore */ }
    }
    m.remove();
    return Math.abs(vv.pageLeft - before) > 0.5;
  }
  // Something under the pointer that scrolls sideways itself (a wide code block or table)
  // keeps its own sideways scrolling.
  function scrollsSideways(el, dx) {
    for (let n = el && el.nodeType === 1 ? el : el && el.parentElement; n && n !== document.body && n !== document.documentElement; n = n.parentElement) {
      const ox = getComputedStyle(n).overflowX;
      if ((ox === "auto" || ox === "scroll") && n.scrollWidth > n.clientWidth + 1) {
        if (dx > 0 ? n.scrollLeft < n.scrollWidth - n.clientWidth - 1 : n.scrollLeft > 0) return n;
      }
    }
    return null;
  }
  function onPinchWheel(e, fromPassive) {
    const vv = window.visualViewport;
    if (!active || !vv || vv.scale <= 1.01 || e.ctrlKey) return; // (ctrl+wheel = the pinch itself)
    if (document.getElementById("orr-lightbox")) return; // the image viewer pans its own image
    let dx = 0, kind = "side";
    if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) dx = e.deltaX;
    else if (e.shiftKey && e.deltaY) { dx = e.deltaY; kind = "shift"; } // Shift + scroll = sideways
    else return;
    if (e.deltaMode === 1) dx *= 16; else if (e.deltaMode === 2) dx *= vv.width;
    const scroller = scrollsSideways(e.target, dx);
    if (scroller) return;
    // A cancelable scroll (a real touchpad's, in the user's Chrome) we simply take over: pan
    // the view ourselves and cancel the browser's own handling — no guessing whether it would
    // have panned (theirs never does; elsewhere this keeps it from moving twice).
    if (e.cancelable && !fromPassive) {
      if (panPinchView(dx)) e.preventDefault();
      return;
    }
    if (pinchNative[kind] === true) {
      // The browser pans it itself — unless several sideways scrolls in a row leave the view
      // exactly where it was (at the same zoom): then that verdict was wrong (e.g. it saw the
      // view settling after a pinch), so pan it ourselves after all.
      const st = pinchStill;
      if (st && st.kind === kind && Math.abs(st.scale - vv.scale) < 0.001 && Math.abs(st.x - vv.pageLeft) < 0.5) st.n++;
      else pinchStill = { kind, x: vv.pageLeft, scale: vv.scale, n: 0 };
      if (pinchStill.n < 5) return;
      pinchNative[kind] = false;
      pinchStill = null;
      pinchLastX = null;
    }
    // (deltas already come in zoomed-page pixels — the browser's own pan moves the view by deltaX)
    if (pinchNative[kind] === false) {
      if (pinchLastX != null && Math.abs(vv.pageLeft - pinchLastX) > 0.5) {
        // the view moved since our last pan without us: the browser pans after all — leave it
        pinchNative[kind] = true;
        pinchLastX = null;
        return;
      }
      if (panPinchView(dx)) { pinchLastX = vv.pageLeft; if (e.cancelable) e.preventDefault(); }
      return;
    }
    // First sideways scrolls while zoomed in: does the browser pan the view itself? Watch for
    // ~120ms (adding up the steps meanwhile); not at the edge it's heading for, where nothing
    // would move either way.
    if (pinchProbe) { if (pinchProbe.kind === kind) pinchProbe.sum += dx; return; }
    const x0 = vv.pageLeft;
    const room = dx > 0 ? pinchDocWidth() - (x0 + vv.width) : x0;
    if (room < 1) return; // at the edge
    const probe = pinchProbe = { kind, x0, scale0: vv.scale, sum: dx };
    setTimeout(() => {
      pinchProbe = null;
      if (pinchNative[kind] !== null) return;
      if (Math.abs(vv.scale - probe.scale0) > 0.001) return; // still zooming: check again next time
      // only a move in the scroll's direction counts (a pinch settling can shift the view either way)
      pinchNative[kind] = (vv.pageLeft - probe.x0) * Math.sign(probe.sum) > 0.5;
      if (!pinchNative[kind] && panPinchView(probe.sum)) pinchLastX = vv.pageLeft; // catch up those steps
    }, 120);
  }
  function syncPinchWheel() {
    const zoomed = !!window.visualViewport && window.visualViewport.scale > 1.01;
    pinchLastX = null; // (zooming moves the view by itself)
    pinchStill = null;
    if (zoomed && !pinchWheelOn) window.addEventListener("wheel", onPinchWheel, { passive: false });
    else if (!zoomed && pinchWheelOn) {
      window.removeEventListener("wheel", onPinchWheel, { passive: false });
      pinchNative.side = pinchNative.shift = null; // check again next time
    }
    pinchWheelOn = zoomed;
  }
  // (The browser's "zoom changed" signal doesn't always arrive, so the scrolls themselves can
  // switch the panning on: a passive watcher that costs nothing at normal zoom.)
  function pinchWatch(e) {
    const vv = window.visualViewport;
    if (!active || pinchWheelOn || !vv || vv.scale <= 1.01) return;
    syncPinchWheel(); // from the next event on
    onPinchWheel(e, true); // and this one (a passive listener can't cancel it)
  }

  // ---- pinch zoom: a horizontal scrollbar for the magnified view ----
  // The browser shows no usable scrollbar for a pinch-zoomed view (its own bars only cover
  // the page's sideways overflow — none here), and the user's touchpad can't pan it. So while
  // zoomed in, draw one along the bottom of what's on screen: the thumb shows where the view
  // is across the page; drag it, or click the track to page left / right. It's sized in CSS
  // pixels divided by the zoom, so it looks the same at any zoom, and moves the view with
  // panPinchView (the visual viewport can't be moved any other way).
  let pinchBar = null, pinchBarRaf = 0;
  const PINCHBAR_PX = 14; // on-screen height
  function placePinchBar() {
    pinchBarRaf = 0;
    const vv = window.visualViewport;
    const want = active && vv && vv.scale > 1.01 && !document.getElementById("orr-lightbox");
    if (!want) { if (pinchBar) pinchBar.style.display = "none"; return; }
    if (!pinchBar || !pinchBar.isConnected) {
      pinchBar = document.createElement("div");
      pinchBar.id = "orr-pinchbar";
      pinchBar.setAttribute("role", "scrollbar");
      pinchBar.setAttribute("aria-orientation", "horizontal");
      pinchBar.setAttribute("aria-label", "scroll the zoomed-in page sideways");
      pinchBar.innerHTML = '<div class="orr-pinchbar-thumb"></div>';
      pinchBar.addEventListener("pointerdown", onPinchBarDown);
      document.body.appendChild(pinchBar);
    }
    const s = vv.scale, docW = pinchDocWidth();
    const h = PINCHBAR_PX / s;
    Object.assign(pinchBar.style, {
      display: "block", left: vv.pageLeft + "px", top: (vv.pageTop + vv.height - h) + "px",
      width: vv.width + "px", height: h + "px", borderRadius: h / 2 + "px",
    });
    const thumb = pinchBar.firstElementChild;
    const tw = Math.max(vv.width * (vv.width / docW), 24 / s);
    const tl = docW > vv.width ? (vv.pageLeft / (docW - vv.width)) * (vv.width - tw) : 0;
    Object.assign(thumb.style, { width: tw + "px", left: tl + "px", top: 2 / s + "px", bottom: 2 / s + "px", borderRadius: h / 2 + "px" });
    pinchBar.setAttribute("aria-valuenow", String(Math.round((vv.pageLeft / Math.max(1, docW - vv.width)) * 100)));
  }
  function schedulePinchBar() { if (!pinchBarRaf) pinchBarRaf = requestAnimationFrame(placePinchBar); }
  // Drag the thumb, or press the track to page towards the click.
  function onPinchBarDown(e) {
    const vv = window.visualViewport;
    if (!vv || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const thumb = pinchBar.firstElementChild;
    const docW = pinchDocWidth();
    const trackPx = (vv.width - thumb.getBoundingClientRect().width) * vv.scale; // on-screen pixels the thumb can travel
    if (e.target !== thumb) { // track: a page towards the pointer
      const r = thumb.getBoundingClientRect();
      panPinchView((e.clientX < r.left ? -1 : 1) * vv.width * 0.9);
      schedulePinchBar();
      return;
    }
    const startX = e.screenX, startLeft = vv.pageLeft;
    pinchBar.classList.add("orr-dragging");
    try { pinchBar.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
    const move = (ev) => {
      if (trackPx <= 0) return;
      const target = startLeft + ((ev.screenX - startX) / trackPx) * (docW - vv.width);
      const dx = Math.max(0, Math.min(docW - vv.width, target)) - vv.pageLeft;
      if (Math.abs(dx) >= 0.5) panPinchView(dx);
      schedulePinchBar();
    };
    const up = () => {
      pinchBar.classList.remove("orr-dragging");
      pinchBar.removeEventListener("pointermove", move);
      pinchBar.removeEventListener("pointerup", up);
      pinchBar.removeEventListener("pointercancel", up);
    };
    pinchBar.addEventListener("pointermove", move);
    pinchBar.addEventListener("pointerup", up);
    pinchBar.addEventListener("pointercancel", up);
  }

  function wireEnhancements() {
    if (window.visualViewport) {
      window.visualViewport.addEventListener("resize", schedulePinchBar);
      window.visualViewport.addEventListener("scroll", schedulePinchBar);
      window.addEventListener("scroll", schedulePinchBar, { passive: true });
      window.visualViewport.addEventListener("resize", syncPinchWheel);
      window.addEventListener("wheel", pinchWatch, { passive: true });
      syncPinchWheel();
    }
    document.addEventListener("keydown", handleKeydown, true);
    let rivalScrollTimer = null;
    window.addEventListener("scroll", () => {
      const b = document.getElementById("orr-top");
      if (b) b.classList.toggle("show", window.scrollY > 500);
      // a rival back-to-top often only appears once you scroll — sweep occasionally
      if (!rivalScrollTimer) rivalScrollTimer = setTimeout(() => { rivalScrollTimer = null; hideRivalBackToTop(); }, 400);
      if (active) kickReplyMores(); // replies coming up below the screen load before you get there
    }, { passive: true });
    window.addEventListener("resize", () => { if (active) kickReplyMores(); }, { passive: true });
    // Video controls only while the pointer is over the video (see hideVideoControls).
    document.addEventListener("mouseover", (e) => {
      const v = hoverVideo(e.target);
      if (v && !v.controls) v.controls = true;
    }, true);
    document.addEventListener("mouseout", (e) => {
      const v = hoverVideo(e.target);
      if (!v || document.fullscreenElement === v) return;
      const to = e.relatedTarget;
      const area = v.closest(".orr-video-wrap") || v;
      if (to && (to === area || area.contains(to))) return; // still over it
      if (tabFocus && area.contains(document.activeElement)) return; // (keyboard focus keeps them)
      v.controls = false;
    }, true);
    // Keyboard: the video keeps a place in the Tab order (hideVideoControls; a <video> without
    // controls has none in Chrome), and its controls show while it has focus — Space plays it.
    // (Chrome puts that focus inside the video's own controls: the video is the active element
    // but matches neither :focus nor :focus-visible — so whether focus came by Tab is tracked.)
    let tabFocus = false;
    document.addEventListener("keydown", (e) => { if (e.key === "Tab") tabFocus = true; }, true);
    document.addEventListener("pointerdown", () => { tabFocus = false; }, true);
    document.addEventListener("focusin", (e) => {
      const v = hoverVideo(e.target);
      if (v && !v.controls) v.controls = true;
    }, true);
    document.addEventListener("focusout", (e) => {
      const v = hoverVideo(e.target);
      if (!v || document.fullscreenElement === v || v.matches(":hover")) return;
      const to = e.relatedTarget;
      const area = v.closest(".orr-video-wrap") || v;
      if (to && (to === area || area.contains(to))) return; // focus stays on it
      v.controls = false;
    }, true);
    // touch screens have no hover: a tap shows them
    document.addEventListener("pointerdown", (e) => {
      if (e.pointerType === "mouse") return;
      const v = hoverVideo(e.target);
      if (v && !v.controls) v.controls = true;
    }, true);
    // Track the gallery under the pointer so arrow keys can page through it.
    document.addEventListener("mouseover", (e) => {
      hoverGallery = (e.target.closest && e.target.closest(".orr-gallery")) || null;
    }, true);
    // Pointing at an app post (or reaching it with Tab) starts its app, ready for its preview.
    let appPointedAt = null;
    const pointAtApp = (e) => {
      const t = active && e.target && e.target.closest ? e.target.closest("#siteTable .thing.link") : null;
      if (t === appPointedAt) return;
      appPointedAt = t;
      if (t) startAppAhead(t);
    };
    document.addEventListener("mouseover", pointAtApp, { passive: true });
    document.addEventListener("focusin", pointAtApp, { passive: true });
    // RES-style hover preview: peek an image/gif by hovering a post link (no click).
    document.addEventListener("mouseover", (e) => {
      if (!hoverPreviewOn) return;
      const a = e.target.closest && e.target.closest(".thing.link a.title, .thing.link a.thumbnail");
      if (!a) return;
      if (onSearchPage()) return; // (search results peek on pointer movement: see mousemove)
      const src = hoverPreviewSrc(a.closest(".thing.link"), a.classList.contains("thumbnail"));
      if (!src) return;
      clearTimeout(hoverImgTimer);
      hoverImgTimer = setTimeout(() => showHoverImg(src), 200);
    }, true);
    document.addEventListener("mousemove", (e) => {
      const moved = e.clientX !== lastMouseX || e.clientY !== lastMouseY;
      lastMouseX = e.clientX; lastMouseY = e.clientY;
      // Search results: peek when the pointer moves onto a result's picture or title —
      // not when results scroll by under a resting pointer (browsers send mouseover then,
      // and a peek per title would pop up all through a scroll).
      if (moved && hoverPreviewOn && onSearchPage()) {
        const a = e.target.closest && e.target.closest(".thing.link a.title, .thing.link a.thumbnail");
        const thing = a && a.closest(".thing.link");
        if (thing && thing !== peekPending && thing.getAttribute("data-fullname") !== peekFor) {
          peekPending = thing;
          clearTimeout(hoverImgTimer);
          hoverImgTimer = setTimeout(() => {
            peekPending = null;
            if (a.matches(":hover")) showPostPeek(thing);
          }, 300);
        }
      }
      const el = document.getElementById("orr-hoverimg");
      if (el && el.style.display === "block") positionHoverImg(el, e.clientX, e.clientY);
      const pk = document.getElementById("orr-hoverpost");
      if (pk && pk.style.display === "block") positionHoverImg(pk, e.clientX, e.clientY);
    }, true);
    document.addEventListener("mouseout", (e) => {
      const a = e.target.closest && e.target.closest(".thing.link a.title, .thing.link a.thumbnail");
      if (!a) return;
      const to = e.relatedTarget;
      if (to && to.closest && to.closest(".thing.link a.title, .thing.link a.thumbnail") === a) return;
      hideHoverImg();
    }, true);
    // Double-click a resized inline comment image to reset it. (Post expando
    // images open the lightbox on click instead of resizing in-place.)
    document.addEventListener("dblclick", (e) => {
      const r = e.target.closest && e.target.closest(".orr-inline-img");
      if (r) { r.style.width = ""; r.style.height = ""; }
    });
    // Refetch reddit preview images whose signed URL has expired (403); a listing thumbnail
    // that stays broken gives way to old reddit's link icon (brokenThumb).
    document.addEventListener("error", (e) => {
      const img = e.target;
      if (!img || img.tagName !== "IMG") return;
      const thumb = !!(img.parentElement && img.parentElement.matches && img.parentElement.matches(".thing.link > a.thumbnail"));
      if (/(?:external-)?preview\.redd\.it/i.test(img.src || "") && !img.dataset.orrRefetched) {
        refreshPreviewUrl(img).then((fixed) => { if (!fixed && thumb) brokenThumb(img); });
      } else if (thumb) brokenThumb(img);
    }, true);
    // Keyboard-activate our role="button" divs (e.g. the expando button) with Enter/Space.
    document.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      const t = e.target;
      if (e.key === " " && t && t.classList && t.classList.contains("orr-show-images")) { e.preventDefault(); t.click(); return; }
      if (t && t.getAttribute && t.getAttribute("role") === "button" &&
          !/^(?:BUTTON|A|INPUT|TEXTAREA|SELECT)$/.test(t.tagName)) {
        e.preventDefault();
        t.click();
      }
    });
    document.addEventListener(
      "mouseover",
      (e) => {
        const pl = e.target.closest && e.target.closest("a.orr-parent");
        if (pl) { if (hoverTimer) clearTimeout(hoverTimer); hoverTimer = setTimeout(() => showParentCard(pl), 300); return; }
        // .side a[href] covers sidebar content Reddit renders from a sub's own
        // markdown (e.g. "related subreddits", moderator links) — arbitrary
        // markup we don't control the classes of. showHoverCard() already only
        // acts on an href matching /r/name/ or /user/name/ exactly, so this
        // just widens where the attempt can start from, not what it accepts.
        const a = e.target.closest && e.target.closest("a.author, .sr-bar a.choice, a.subreddit, .side a[href]");
        if (!a) {
          if (!(e.target.closest && e.target.closest("#orr-hovercard"))) {
            if (hoverTimer) { clearTimeout(hoverTimer); hoverTimer = null; }
          }
          return;
        }
        if (hoverTimer) clearTimeout(hoverTimer);
        hoverTimer = setTimeout(() => showHoverCard(a), 350);
      },
      true
    );
    document.addEventListener("mouseout", (e) => {
      const to = e.relatedTarget;
      if (to && to.closest && (to.closest("#orr-hovercard") || to.closest("a.author, .sr-bar a.choice, a.subreddit, .side a[href], a.orr-parent"))) return;
      if (hoverTimer) { clearTimeout(hoverTimer); hoverTimer = null; }
      setTimeout(() => {
        const c = document.getElementById("orr-hovercard");
        if (c && !c.matches(":hover")) hideHoverCard();
      }, 250);
    });
  }

  // Per-render pass: chrome, night, filters, tags, new-comments; reset keyboard.
  // Render image links inside comment/post bodies as inline <img> (RES-style).
  function inlineImages(scope) {
    const root = scope && scope.querySelectorAll ? scope : document;
    let links;
    try {
      links = root.querySelectorAll(".md a[href], .usertext-body a[href]");
    } catch (e) {
      return;
    }
    for (const a of links) {
      if (a.dataset.orrImg) continue;
      // a link already wrapping its media (an inline image/GIF in a new-Reddit body) — don't show it twice
      if (a.querySelector("img, video")) continue;
      // nor one of ours: a picture's download button (⤓, addDownloadButtons) links to the same
      // picture, and this pass runs again as comments load — it showed the picture a second
      // time, inside the first (2026-12-15, an r/AskReddit comment linking to a GIF)
      if (a.classList.contains("orr-dl") || a.closest(".orr-inline-img")) continue;
      const href = a.getAttribute("href") || "";
      if (!isImageUrl(href)) continue;
      a.dataset.orrImg = "1";
      const wrap = document.createElement("div");
      wrap.className = "orr-inline-img";
      const img = document.createElement("img");
      img.setAttribute("loading", "lazy");
      img.src = href;
      wrap.appendChild(img);
      a.insertAdjacentElement("afterend", wrap);
    }
  }

  // Give a Reddit video its sound back via proper MSE-based playback. v.redd.it
  // serves video and audio as separate DASH representations; rather than playing
  // them in two independent <video>/<audio> elements and correcting drift with JS
  // (fragile, and needed constant seeking/rate-nudging to avoid stutter on weaker
  // hardware), hand the manifest to dash.js, which demuxes both tracks into this
  // ONE <video> element via Media Source Extensions. Sync then becomes the
  // browser's own media pipeline's job, same as any ordinary muxed video — no
  // JS-driven seeking or rate correction needed. Since the video now carries a
  // real audio track, the browser's native per-video controls (mute/volume) work
  // as-is; mute is additionally exposed as ONE global toggle (#orr-mute-all,
  // see ensureUiChrome) that applies to every reddit video at once. Defaults to
  // muted (DEFAULTS.videoMuted in common.js) — safer for autoplay-in-feed — but
  // remembers an explicit unmute across sessions like any other pref.
  let orrVideoMuted = true;
  let videoLoopOn = false, videoSpeed = 1, videoVolume = null; // remembered video prefs (ui blob + videoLoop bool)
  let hoverPreviewOn = true, lastMouseX = 0, lastMouseY = 0;
  let expandImagesOn = false;
  function updateUi(patch) { dataCache.ui = Object.assign({}, dataCache.ui, patch); ORR.setPrefs({ ui: dataCache.ui }); }
  // Set both the property AND the HTML attribute: autoplay-permission checks in
  // some engines don't reliably treat a JS-only `.muted = true` the same as the
  // attribute being present, which was silently blocking autoplay-with-sound
  // videos (NotAllowedError) even though they were "muted" by the property alone.
  function applyVideoMuted(v, m) {
    v.muted = m;
    if (m) v.setAttribute("muted", ""); else v.removeAttribute("muted");
  }
  function paintMuteAllBtn() {
    const b = document.getElementById("orr-mute-all");
    if (!b) return;
    b.textContent = orrVideoMuted ? "🔇" : "🔊";
    b.setAttribute("aria-pressed", orrVideoMuted ? "true" : "false");
    const lbl = orrVideoMuted ? "unmute all videos" : "mute all videos";
    b.title = lbl;
    b.setAttribute("aria-label", lbl);
  }
  function updateMuteAllVisibility() {
    const b = document.getElementById("orr-mute-all");
    if (b) b.classList.toggle("show", !!document.querySelector("video.reddit-video[data-dash-url]"));
  }
  function isInViewport(el) {
    const r = el.getBoundingClientRect();
    return r.bottom > 0 && r.top < (window.innerHeight || document.documentElement.clientHeight) && r.right > 0 && r.left < (window.innerWidth || document.documentElement.clientWidth);
  }
  function setVideoMuted(m) {
    orrVideoMuted = !!m;
    document.querySelectorAll("video.reddit-video").forEach((v) => {
      applyVideoMuted(v, orrVideoMuted);
      // Toggling this button is itself a user gesture, so a currently-visible
      // video that's paused (e.g. its first autoplay attempt was rejected
      // while unmuted) can safely retry now — play() is allowed here
      // regardless of mute state since it's gesture-driven, not autoplay.
      if (autoplayOn && v.paused && v.dataset.orrWant !== "pause" && isInViewport(v)) {
        v.dataset.orrWant = "play";
        v.play().catch(() => {});
      }
    });
    paintMuteAllBtn();
    ORR.setPrefs({ videoMuted: orrVideoMuted });
  }

  // Loaded lazily (see wireRedditVideo) and only once per page — dash.js is a
  // ~740KB module, not worth fetching/parsing on pages with no video, or before
  // the user actually presses play.
  let dashModulePromise = null;
  function loadDashJs() {
    if (!dashModulePromise) dashModulePromise = import(api.runtime.getURL("vendor/dash.mediaplayer.min.js"));
    return dashModulePromise;
  }

  // ---- the add-on's own video player, for a browser that can't play H.264 (softvideo.mjs) ----
  // Reddit's videos, and most of what it links to, are H.264 + AAC in MP4. A browser without
  // an H.264 decoder showed every one as a black box. That covers Firefox on Linux without
  // the system's FFmpeg, Windows "N" without the Media Feature Pack, and Opera on Linux.
  // There the add-on plays them itself with FFmpeg's decoders in WebAssembly (2026-12-15). That
  // happens when the browser says it can't play H.264 (canPlayType), or when a video fails with a
  // decoding error. `softVideo: "always"` in the add-on's storage uses it for every video (tests).
  let softVideoAlways = false, noH264 = null, softModP = null;
  function lacksH264() {
    if (noH264 === null) {
      try { noH264 = document.createElement("video").canPlayType('video/mp4; codecs="avc1.64001F"') === ""; } catch (e) { noH264 = false; }
    }
    return noH264;
  }
  function softWanted() { return softVideoAlways || lacksH264(); }
  function loadSoftVideo() {
    if (!softModP) softModP = import(api.runtime.getURL("softvideo.mjs"));
    return softModP;
  }
  // What the player reads: a Reddit video's DASH manifest (its picture and its sound), else
  // the MP4 itself (a smaller rendition when Reddit's page offered one: packagedMp4). Nothing
  // for a video that isn't an MP4 (a WebM the browser plays itself; the player has only H.264).
  function softSourceOf(video) {
    const dash = video.getAttribute("data-dash-url");
    if (dash && /^https:\/\/v\.redd\.it\//.test(dash)) return { manifest: dash };
    const source = video.querySelector("source[src]");
    const s = video.getAttribute("data-orr-soft-src") || video.currentSrc || video.src || (source && source.src) || "";
    if (!/^https:\/\//i.test(s)) return null;
    const mp4 = /\.(mp4|gifv|m4v|mov)(\?|#|$)|[?&]format=mp4|packaged-media\.redd\.it\/|\/\/v\.redd\.it\//i.test(s) || (source && /mp4/i.test(source.type || ""));
    return mp4 ? { url: s } : null;
  }
  function useSoftVideo(video, playNow) {
    if (!video || video._orrSoftP || video.srcObject) return;
    const src = softSourceOf(video);
    if (!src) return;
    video.dataset.orrSoft = "1";
    // (the browser's own controls can't drive this player, and show an error: the add-on's bar
    // instead — data-orr-hc: controls hidden until hovered, see hideVideoControls)
    if (video.controls || video.dataset.orrHc) addVideoControls(video);
    let want = false;
    const ready = loadSoftVideo().then((m) => m.attach(video, src, { onError: () => softVideoFailed(video) }));
    video._orrSoftP = ready;
    // (until the player is in, a play asked for waits for it: attach puts the real ones in)
    Object.defineProperty(video, "play", { configurable: true, value: () => { want = true; return ready.then((p) => (want ? p.play() : undefined)); } });
    Object.defineProperty(video, "pause", { configurable: true, value: () => { want = false; } });
    ready.catch((e) => {
      try { console.info("[Classic Layout for Reddit] couldn't load the add-on's video player: " + (e && e.message ? e.message : e)); } catch (x) { /* no console */ }
      softVideoFailed(video);
    });
    if (playNow || video.autoplay) video.play().catch(() => {});
  }
  function softVideoFailed(video) {
    if (!video.isConnected || video.dataset.orrSoftFailed) return;
    video.dataset.orrSoftFailed = "1";
    const p = document.createElement("p");
    p.className = "orr-video-note";
    p.textContent = "This browser can't play this video (it has no H.264 decoder), and the add-on's own player couldn't either.";
    (video.closest(".orr-video-wrap") || video).insertAdjacentElement("afterend", p);
  }
  // A video that fails to play: the add-on's own player takes it over, in a browser without
  // H.264, or when the failure was a decoding one; at once if it had been asked to play.
  let softWatching = false;
  function watchVideoFailures() {
    if (softWatching) return;
    softWatching = true;
    document.addEventListener("play", (e) => { if (e.target && e.target.tagName === "VIDEO") e.target._orrPlayAsked = Date.now(); }, true);
    document.addEventListener("error", (e) => {
      const el = e.target;
      const video = el && el.tagName === "VIDEO" ? el : el && el.tagName === "SOURCE" && el.parentElement && el.parentElement.tagName === "VIDEO" ? el.parentElement : null;
      if (!video || video._orrSoftP || video.srcObject) return;
      const err = video.error;
      const undecodable = err && (err.code === 3 || (err.code === 4 && /codec|decod|NO_SUPPORTED_STREAMS|unsupported/i.test(err.message || "")));
      if (!softWanted() && !undecodable) return;
      useSoftVideo(video, video.autoplay || Date.now() - (video._orrPlayAsked || 0) < 15000); // (an MP4 only: softSourceOf)
    }, true);
  }

  // dash.js's own representation-selection logic throws internally against
  // Reddit's raw manifest ("period[i.index] is undefined" / "entries() is not
  // iterable") — happens during initial selection, not just later ABR
  // switches, so disabling autoSwitchBitrate alone doesn't stop it. RES's own
  // dash.js integration avoids this by trimming the manifest to a single video
  // Representation and handing dash.js a blob: URL instead of the remote one —
  // tried that here too, but Reddit's page CSP connect-src doesn't allow
  // blob:, so dash.js's own fetch of it gets blocked outright (worse: no
  // playback at all, not just console noise). Reverted; the errors are noisy
  // but don't block actual playback, unlike the CSP wall. A real fix would
  // need dash.js's own internal manifest object shape via loadWithManifest()
  // instead of a URL — more fragile than this is worth for now.

  function wireRedditVideo(video) {
    if (!video || video.dataset.orrDashWired || video._orrSoftP) return;
    if (softWanted()) { useSoftVideo(video); return; } // (no H.264 here: it plays picture and sound itself)
    const dashUrl = video.getAttribute("data-dash-url") || "";
    if (!dashUrl) return; // no separate audio track — the plain <source> already plays fine
    video.dataset.orrDashWired = "1";
    applyVideoMuted(video, orrVideoMuted);

    // If v.redd.it won't serve us the manifest (it now 403s all our contexts), the
    // player can only ever show a black box — swap in the "Watch on Reddit" fallback.
    redditVideoReachable(dashUrl).then((ok) => { if (!ok && video.isConnected) showVideoFallback(video); });

    // Don't attach dash.js (or fetch anything) until the user actually presses
    // play: this runs for every visible video on the page (e.g. every post in a
    // feed), and dash.js starts fetching the manifest+segments the moment it's
    // attached, regardless of the video's own `preload` attribute.
    video.addEventListener("play", () => {
      loadDashJs()
        .then((mod) => {
          if (!video.isConnected) return; // navigated away before dash.js finished loading
          const player = mod.MediaPlayer().create();
          video._orrDashPlayer = player;
          // We don't offer a quality picker, so at least stop dash.js from
          // evaluating bitrate switches on Reddit's short representation ladder
          // (that's where the "period[i.index] is undefined" noise comes from).
          try { player.updateSettings({ streaming: { abr: { autoSwitchBitrate: { video: false, audio: false } } } }); } catch (e) {}
          player.initialize(video, dashUrl, false);
          // attachSource (inside initialize) swaps the element's media source out
          // from under the native <source> that was already playing, so the video
          // isn't actually ready yet — resuming immediately gets silently dropped.
          // Worse: dash.js's own representation-selection bug against Reddit's raw
          // manifest ("period[i.index] is undefined") makes it abort and restart
          // the stream from scratch internally, for some videos more than once —
          // each restart re-pauses it right after we've resumed it. So this isn't
          // a one-shot resume: keep resuming every time it becomes playable again
          // (bounded, in case a given video's manifest never stops erroring),
          // converging once dash.js finally stops resetting itself. Unless
          // autoplay already paused it deliberately (scrolled out while this was
          // loading), tracked via data-orr-want (see autoplayMedia).
          let resumeAttempts = 0;
          video.addEventListener("canplay", function onCanPlay() {
            if (video.dataset.orrWant === "pause") { video.removeEventListener("canplay", onCanPlay); return; }
            if (!video.paused) return; // already playing, nothing to do
            if (++resumeAttempts > 8) { video.removeEventListener("canplay", onCanPlay); return; }
            video.play().catch(() => {});
          });
        })
        .catch(() => { /* dash.js unavailable → the plain <source src=fallback_url> keeps playing, just silent */ });
    }, { once: true });
  }

  function wireRedditVideos(scope) {
    const root = scope && scope.querySelectorAll ? scope : document;
    hideVideoControls(root); // also covers videos inserted after the page's enhance pass
    let vids;
    try { vids = root.querySelectorAll("video.reddit-video[data-dash-url]"); } catch (e) { return; }
    // Warm the shared dash.js module (not any per-video manifest/segments — see
    // wireRedditVideo) as soon as we know a dash video exists on the page, not
    // only once the user presses play. Its ~740KB fetch is what was pushing the
    // post-swap resume play() past the browser's gesture-exemption window,
    // making it get silently rejected and forcing a second manual click.
    if (vids.length) loadDashJs().catch(() => {});
    vids.forEach(wireRedditVideo);
    updateMuteAllVisibility();
  }

  // v.redd.it now serves fragmented CMAF (not directly playable) AND 403s every
  // media request the extension can make — page fetch, content-script fetch, and
  // even the CORS-exempt background fetch (verified) — because it requires Reddit's
  // own signed-URL/app pipeline. So when a reddit-video's manifest is unreachable
  // we can't play it; replace the dead black box with a poster + "Watch on Reddit"
  // that reopens the post with the extension standing down (see #orr-native in
  // start()), letting Reddit's own player handle it. One background probe per page;
  // if Reddit ever restores open access, the probe passes and normal playback stays.
  let redditVideoReachP = null;
  function redditVideoReachable(dashUrl) {
    if (redditVideoReachP) return redditVideoReachP;
    redditVideoReachP = Promise.resolve(api.runtime.sendMessage({ type: "orr-vreddit-fetch", url: dashUrl }))
      .then((res) => !!(res && res.ok))
      .catch(() => false);
    return redditVideoReachP;
  }
  function showVideoFallback(video) {
    if (!video || video.dataset.orrFellBack) return;
    video.dataset.orrFellBack = "1";
    const container = video.closest(".expando-container") || (video.closest(".orr-video-wrap") || video).parentNode;
    if (!container) return;
    const thing = video.closest(".thing.link");
    const permalink = (thing && thing.getAttribute("data-permalink")) || location.pathname;
    const poster = video.getAttribute("poster") || "";
    const fb = document.createElement("div");
    fb.className = "orr-video-fallback";
    if (poster) { const im = document.createElement("img"); im.className = "orr-video-poster"; im.src = poster; fb.appendChild(im); }
    const a = document.createElement("a");
    a.className = "orr-watch-reddit";
    a.href = permalink.replace(/\/+$/, "") + "/#orr-native";
    a.target = "_blank"; a.rel = "noopener noreferrer";
    a.textContent = "▶ Watch on Reddit";
    fb.appendChild(a);
    container.textContent = "";
    container.appendChild(fb);
  }

  // ---- the video player's control bar: play, seek, time, volume, speed, loop, fullscreen ----
  // Our own bar over the bottom of the video, in place of the browser's controls: the same on
  // every video (dash.js or a plain file) and in every browser, with speed and loop in it. It
  // shows while the pointer is over the video, it has focus, or it's paused; while it plays
  // it fades after 2s without the pointer moving. Keys while the video has focus: Space plays /
  // pauses, ←/→ go 5s back/forward (handleKeydown stands aside); other keys stay the site's.
  const VIDEO_SPEEDS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
  // Icons: SVG paths, built as nodes (vIcon). A path's second item: drawn as a line, not filled.
  const VICON = {
    play: [["M8 5v14l11-7z"]],
    pause: [["M6 5h4v14H6zM14 5h4v14h-4z"]],
    vol: [["M3 9h4l5-4v14l-5-4H3z"], ["M15.5 9a4 4 0 0 1 0 6M18 6.5a7.5 7.5 0 0 1 0 11", 1]],
    mute: [["M3 9h4l5-4v14l-5-4H3z"], ["M16 9.5l5 5M21 9.5l-5 5", 1]],
    loop: [["M17 2.5l3 3-3 3M20 5.5H8a4 4 0 0 0-4 4v1.5M7 21.5l-3-3 3-3M4 18.5h12a4 4 0 0 0 4-4V13", 1]],
    full: [["M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5", 1]],
    unfull: [["M9 4v5H4M20 9h-5V4M15 20v-5h5M4 15h5v5", 1]],
  };
  const VLINE = { fill: "none", stroke: "currentColor", "stroke-width": "2", "stroke-linecap": "round", "stroke-linejoin": "round" };
  function vIcon(name) {
    const NS = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(NS, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");
    VICON[name].forEach(([d, line]) => {
      const p = document.createElementNS(NS, "path");
      p.setAttribute("d", d);
      if (line) Object.keys(VLINE).forEach((k) => p.setAttribute(k, VLINE[k]));
      svg.appendChild(p);
    });
    return svg;
  }
  const setVIcon = (el, name) => el.replaceChildren(vIcon(name));
  function vTime(s) {
    s = Number.isFinite(s) && s > 0 ? Math.floor(s) : 0;
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = String(s % 60).padStart(2, "0");
    return h ? h + ":" + String(m).padStart(2, "0") + ":" + sec : m + ":" + sec;
  }
  function vButton(cls, label, icon, onClick) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = cls;
    b.setAttribute("aria-label", label);
    b.title = label;
    if (icon) setVIcon(b, icon);
    b.addEventListener("click", (e) => { e.preventDefault(); e.stopPropagation(); onClick(e); });
    return b;
  }
  // A horizontal slider (0..1): drag or click it; with focus, ←/→ call onStep(-1/+1).
  function vSlider(cls, label, onSet, onStep) {
    const el = document.createElement("div");
    el.className = "orr-vslider " + cls;
    el.tabIndex = 0;
    el.setAttribute("role", "slider");
    el.setAttribute("aria-label", label);
    el.innerHTML = '<div class="orr-vtrack"><div class="orr-vbuf"></div><div class="orr-vplayed"></div><div class="orr-vknob"></div></div>';
    const track = el.firstChild, buf = track.children[0], played = track.children[1], knob = track.children[2];
    const frac = (e) => {
      const r = track.getBoundingClientRect();
      return r.width ? Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)) : 0;
    };
    el.addEventListener("pointerdown", (e) => {
      if (e.button) return;
      e.preventDefault();
      e.stopPropagation();
      el.focus({ preventScroll: true });
      try { el.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      el.classList.add("drag");
      onSet(frac(e));
      const move = (ev) => onSet(frac(ev));
      const up = () => {
        el.classList.remove("drag");
        el.removeEventListener("pointermove", move);
        el.removeEventListener("pointerup", up);
        el.removeEventListener("pointercancel", up);
      };
      el.addEventListener("pointermove", move);
      el.addEventListener("pointerup", up);
      el.addEventListener("pointercancel", up);
    });
    el.addEventListener("click", (e) => e.stopPropagation());
    el.addEventListener("keydown", (e) => {
      const d = e.key === "ArrowRight" || e.key === "ArrowUp" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowDown" ? -1 : 0;
      if (!d) return;
      e.preventDefault();
      e.stopPropagation();
      onStep(d);
    });
    el.paint = (v, b, text) => {
      const p = Math.min(1, Math.max(0, v || 0)) * 100 + "%";
      played.style.width = p;
      knob.style.left = p;
      if (b != null) buf.style.width = Math.min(1, Math.max(0, b)) * 100 + "%";
      if (text != null) el.setAttribute("aria-valuetext", text);
    };
    el.frac = frac;
    return el;
  }
  function setVideoLoop(on) {
    videoLoopOn = !!on;
    document.querySelectorAll(".orr-video-wrap video, video.orr-directvideo, .expando video").forEach((v) => {
      v.loop = videoLoopOn || v.hasAttribute("data-orr-gif");
      if (v._orrPaintLoop) v._orrPaintLoop();
    });
    ORR.setPrefs({ videoLoop: videoLoopOn });
  }
  function toggleVideoFullscreen(wrap) {
    try {
      if (document.fullscreenElement) document.exitFullscreen();
      else if (wrap.requestFullscreen) wrap.requestFullscreen().catch(() => {});
    } catch (e) { /* not allowed */ }
  }
  // The page-wide parts, once: a click elsewhere closes an open speed menu; fullscreen icons.
  let videoBarsWired = false;
  function wireVideoBars() {
    if (videoBarsWired) return;
    videoBarsWired = true;
    document.addEventListener("pointerdown", (e) => {
      document.querySelectorAll(".orr-vmenu.open").forEach((m) => { if (!m.parentNode.contains(e.target)) m.classList.remove("open"); });
    }, true);
    document.addEventListener("fullscreenchange", () => {
      document.querySelectorAll(".orr-vhas").forEach((w) => { if (w._orrPaintFull) w._orrPaintFull(); });
    });
  }
  function addVideoControls(video) {
    if (!video || video.dataset.orrVctl) return;
    video.dataset.orrVctl = "1";
    const gif = video.hasAttribute("data-orr-gif"); // (Reddit's GIF-style videos: silent, always loop)
    video.loop = videoLoopOn || gif;
    try { if (videoSpeed && videoSpeed !== 1) video.playbackRate = videoSpeed; } catch (e) {}
    if (videoVolume != null) { try { video.volume = videoVolume; } catch (e) {} }
    let wrap = video.closest(".orr-video-wrap");
    if (!wrap) {
      wrap = document.createElement("span");
      wrap.className = "orr-video-wrap";
      if (video.parentNode) video.parentNode.insertBefore(wrap, video);
      wrap.appendChild(video);
    }
    if (wrap.querySelector(":scope > .orr-vbar")) return; // controls already present
    video.controls = false; // (ours instead: see hoverVideo)
    video.removeAttribute("controls");
    if (!video.hasAttribute("tabindex")) video.setAttribute("tabindex", "0");
    wrap.classList.add("orr-vhas");
    if (video.paused && !video.currentTime && !video.autoplay) wrap.classList.add("orr-vfresh");

    const playPause = () => { if (video.paused || video.ended) video.play().catch(() => {}); else video.pause(); };
    const seekBy = (d) => {
      const dur = video.duration;
      if (!Number.isFinite(dur)) return;
      video.currentTime = Math.min(dur, Math.max(0, video.currentTime + d));
    };
    const setVolume = (v) => {
      v = Math.min(1, Math.max(0, v));
      try { video.volume = v; } catch (e) { /* ignore */ }
      applyVideoMuted(video, v === 0);
    };
    const toggleMute = () => {
      if (video.muted || video.volume === 0) {
        if (video.volume === 0) { try { video.volume = 0.5; } catch (e) { /* ignore */ } }
        applyVideoMuted(video, false);
      } else applyVideoMuted(video, true);
    };

    const big = vButton("orr-vbig", "play", "play", () => { video.play().catch(() => {}); });
    const bar = document.createElement("div");
    bar.className = "orr-vbar";
    const playBtn = vButton("orr-vplay", "play", "play", playPause);
    const time = document.createElement("span");
    time.className = "orr-vtime";
    const seek = vSlider("orr-vseek", "seek", (f) => {
      if (Number.isFinite(video.duration)) video.currentTime = f * video.duration;
    }, (d) => seekBy(5 * d));
    const tip = document.createElement("div");
    tip.className = "orr-vtip";
    seek.appendChild(tip);
    seek.addEventListener("pointermove", (e) => {
      const f = seek.frac(e);
      tip.textContent = vTime(f * (video.duration || 0));
      tip.style.left = f * 100 + "%";
    });
    const vol = document.createElement("div");
    vol.className = "orr-vvol";
    const muteBtn = vButton("orr-vmute", "mute", "vol", toggleMute);
    const volSlider = vSlider("orr-vvolume", "volume", setVolume, (d) => setVolume((video.muted ? 0 : video.volume) + 0.1 * d));
    vol.appendChild(muteBtn);
    vol.appendChild(volSlider);
    const speedWrap = document.createElement("div");
    speedWrap.className = "orr-vspeedwrap";
    const menu = document.createElement("div");
    menu.className = "orr-vmenu";
    menu.setAttribute("role", "menu");
    const closeMenu = () => menu.classList.remove("open");
    const speedBtn = vButton("orr-vspeed", "playback speed", null, () => {
      menu.classList.toggle("open");
      const on = menu.querySelector("button.on");
      if (menu.classList.contains("open") && on) on.focus({ preventScroll: true });
    });
    speedBtn.setAttribute("aria-haspopup", "menu");
    VIDEO_SPEEDS.slice().reverse().forEach((r) => {
      const b = vButton("", r + "×", null, () => {
        try { video.playbackRate = r; } catch (e) { /* ignore */ }
        closeMenu();
        speedBtn.focus({ preventScroll: true });
      });
      b.setAttribute("role", "menuitemradio");
      b.dataset.rate = String(r);
      b.textContent = r === 1 ? "normal" : r + "×";
      menu.appendChild(b);
    });
    speedWrap.appendChild(menu);
    speedWrap.appendChild(speedBtn);
    const loopBtn = vButton("orr-vloop", "loop", "loop", () => setVideoLoop(!video.loop));
    const fullBtn = vButton("orr-vfull", "fullscreen", "full", () => toggleVideoFullscreen(wrap));
    bar.appendChild(playBtn);
    bar.appendChild(time);
    bar.appendChild(seek);
    if (!gif) bar.appendChild(vol);
    bar.appendChild(speedWrap);
    if (!gif) bar.appendChild(loopBtn);
    if (wrap.requestFullscreen) bar.appendChild(fullBtn);
    wrap.appendChild(big);
    wrap.appendChild(bar);

    // ---- painting ----
    const paintPlay = () => {
      const paused = video.paused || video.ended;
      wrap.classList.toggle("orr-vpaused", paused);
      setVIcon(playBtn, paused ? "play" : "pause");
      playBtn.title = paused ? "play" : "pause";
      playBtn.setAttribute("aria-label", playBtn.title);
    };
    const paintTime = () => {
      const dur = video.duration, cur = video.currentTime || 0;
      const known = Number.isFinite(dur) && dur > 0;
      time.textContent = vTime(cur) + " / " + (known ? vTime(dur) : "–:––");
      let b = 0;
      try { if (known && video.buffered.length) b = video.buffered.end(video.buffered.length - 1) / dur; } catch (e) { /* ignore */ }
      seek.paint(known ? cur / dur : 0, b, vTime(cur) + " of " + (known ? vTime(dur) : "unknown"));
    };
    const paintVolume = () => {
      const muted = video.muted || video.volume === 0;
      setVIcon(muteBtn, muted ? "mute" : "vol");
      muteBtn.title = muted ? "unmute" : "mute";
      muteBtn.setAttribute("aria-label", muteBtn.title);
      volSlider.paint(muted ? 0 : video.volume, null, Math.round((muted ? 0 : video.volume) * 100) + "%");
    };
    const paintSpeed = () => {
      const r = video.playbackRate || 1;
      speedBtn.textContent = (Math.round(r * 100) / 100) + "×";
      menu.querySelectorAll("button").forEach((b) => {
        const on = Number(b.dataset.rate) === r;
        b.classList.toggle("on", on);
        b.setAttribute("aria-checked", on ? "true" : "false");
      });
    };
    const paintLoop = () => {
      loopBtn.classList.toggle("on", !!video.loop);
      loopBtn.setAttribute("aria-pressed", video.loop ? "true" : "false");
      loopBtn.title = video.loop ? "loop: on" : "loop: off";
    };
    const paintFull = () => {
      const on = document.fullscreenElement === wrap;
      setVIcon(fullBtn, on ? "unfull" : "full");
      fullBtn.title = on ? "exit fullscreen" : "fullscreen";
      fullBtn.setAttribute("aria-label", fullBtn.title);
    };
    video._orrPaintLoop = paintLoop;
    paintPlay(); paintTime(); paintVolume(); paintSpeed(); paintLoop(); paintFull();

    // smooth progress while playing (timeupdate comes only ~4 times a second)
    let raf = 0;
    const tick = () => {
      raf = 0;
      if (!video.isConnected) return;
      paintTime();
      if (!video.paused && !video.ended) raf = requestAnimationFrame(tick);
    };
    video.addEventListener("play", () => {
      wrap.classList.remove("orr-vfresh");
      paintPlay();
      if (!raf) raf = requestAnimationFrame(tick);
    });
    video.addEventListener("pause", paintPlay);
    video.addEventListener("ended", paintPlay);
    ["timeupdate", "durationchange", "loadedmetadata", "progress", "seeked", "emptied"].forEach((t) => video.addEventListener(t, paintTime));
    video.addEventListener("ratechange", () => {
      paintSpeed();
      const r = video.playbackRate || 1;
      if (r !== videoSpeed) { videoSpeed = r; updateUi({ videoSpeed: r }); }
    });
    video.addEventListener("volumechange", () => {
      paintVolume();
      if (video.volume !== videoVolume) { videoVolume = video.volume; updateUi({ videoVolume: video.volume }); }
    });
    wrap._orrPaintFull = paintFull; // (see wireVideoBars)

    // ---- pointer: click plays/pauses, double-click is fullscreen; a tap first shows the bar ----
    let lastPointer = "mouse", showTimer = 0, idleTimer = 0;
    const showBar = (ms) => {
      wrap.classList.add("orr-vshow");
      clearTimeout(showTimer);
      showTimer = setTimeout(() => wrap.classList.remove("orr-vshow"), ms);
    };
    video.addEventListener("pointerdown", (e) => { lastPointer = e.pointerType || "mouse"; });
    video.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      closeMenu();
      if (lastPointer !== "mouse" && !wrap.classList.contains("orr-vshow") && !wrap.classList.contains("orr-vpaused")) { showBar(3000); return; }
      playPause();
      if (lastPointer !== "mouse") showBar(3000);
    });
    video.addEventListener("dblclick", (e) => { e.preventDefault(); e.stopPropagation(); toggleVideoFullscreen(wrap); });
    wrap.addEventListener("pointermove", (e) => {
      if (e.pointerType && e.pointerType !== "mouse") return;
      wrap.classList.remove("orr-vidle");
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => { if (!bar.matches(":hover") && !menu.classList.contains("open")) wrap.classList.add("orr-vidle"); }, 2000);
    });
    wrap.addEventListener("pointerleave", () => { clearTimeout(idleTimer); wrap.classList.remove("orr-vidle"); closeMenu(); });
    bar.addEventListener("click", (e) => e.stopPropagation());
    wireVideoBars();

    // ---- keys, while focus is in the player ----
    wrap.addEventListener("keydown", (e) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const k = e.key;
      if (k === "Escape" && menu.classList.contains("open")) { closeMenu(); speedBtn.focus({ preventScroll: true }); }
      else if (k === " " && e.target.tagName !== "BUTTON") playPause();
      else if (k === "ArrowLeft" || k === "ArrowRight") seekBy(k === "ArrowRight" ? 5 : -5);
      else if ((k === "ArrowUp" || k === "ArrowDown") && menu.contains(e.target)) {
        const items = Array.from(menu.querySelectorAll("button"));
        const i = items.indexOf(e.target) + (k === "ArrowDown" ? 1 : -1);
        if (items[i]) items[i].focus({ preventScroll: true });
      } else return; // (letters and ↑/↓ stay the site's: a click on the video gives it focus)
      e.preventDefault();
      e.stopPropagation();
    });
  }
  function enhanceVideoControls(scope) {
    const root = scope && scope.querySelectorAll ? scope : document;
    if (softWanted()) { try { root.querySelectorAll("video").forEach((v) => useSoftVideo(v)); } catch (e) {} }
    try { root.querySelectorAll(".expando video, video.reddit-video, video.orr-directvideo, .orr-oembed video").forEach(addVideoControls); } catch (e) {}
  }

  // ---- image lightbox (click an expanded image → fullscreen zoom / pan / paging) ----
  let lightboxState = null, lightboxKey = null, lightboxDragMove = null, lightboxDragUp = null;
  function closeLightbox() {
    const lb = document.getElementById("orr-lightbox");
    if (lb) lb.remove();
    if (lightboxKey) document.removeEventListener("keydown", lightboxKey, true);
    if (lightboxDragMove) window.removeEventListener("mousemove", lightboxDragMove);
    if (lightboxDragUp) window.removeEventListener("mouseup", lightboxDragUp);
    lightboxState = lightboxKey = lightboxDragMove = lightboxDragUp = null;
    document.documentElement.classList.remove("orr-lb-open");
  }
  function lightboxRender() {
    const s = lightboxState; if (!s) return;
    const img = document.getElementById("orr-lb-img"); if (!img) return;
    if (img.getAttribute("src") !== s.srcs[s.idx]) {
      img.onerror = () => { img.onerror = null; refreshPreviewUrl(img); };
      img.src = s.srcs[s.idx];
    }
    // Keep at least the far edge of the scaled image reachable at the viewport
    // edge, rather than letting it be dragged/panned entirely out of view.
    const maxX = Math.max(0, (img.offsetWidth * s.scale - window.innerWidth) / 2);
    const maxY = Math.max(0, (img.offsetHeight * s.scale - window.innerHeight) / 2);
    s.tx = Math.min(maxX, Math.max(-maxX, s.tx));
    s.ty = Math.min(maxY, Math.max(-maxY, s.ty));
    img.style.transform = `translate(${s.tx}px, ${s.ty}px) scale(${s.scale})`;
    img.style.cursor = s.scale > 1 ? "grab" : "zoom-in";
    const c = document.getElementById("orr-lb-count");
    if (c) c.textContent = s.srcs.length > 1 ? `${s.idx + 1} / ${s.srcs.length}` : "";
    const link = document.getElementById("orr-lb-open");
    if (link) link.href = s.srcs[s.idx];
    const cap = document.getElementById("orr-lb-caption");
    if (cap) paintCaption(cap, s.caps && s.caps[s.idx]);
  }
  function lightboxTo(delta) {
    const s = lightboxState; if (!s || s.srcs.length < 2) return;
    s.idx = (s.idx + delta + s.srcs.length) % s.srcs.length;
    s.scale = 1; s.tx = 0; s.ty = 0;
    lightboxRender();
  }
  function openLightbox(srcs, idx, captions) {
    // (captions: a gallery's, one per picture, kept in step with srcs)
    const all = srcs || [];
    const caps = all.map((s, i) => (captions && captions[i]) || null).filter((c, i) => all[i]);
    srcs = all.filter(Boolean);
    if (!srcs.length) return;
    closeLightbox();
    lightboxState = { srcs, caps, idx: Math.min(Math.max(idx || 0, 0), srcs.length - 1), scale: 1, tx: 0, ty: 0 };
    const lb = document.createElement("div");
    lb.id = "orr-lightbox";
    const multi = srcs.length > 1;
    lb.innerHTML =
      `<div class="orr-lb-bar"><span id="orr-lb-count"></span>` +
        `<a id="orr-lb-open" target="_blank" rel="noopener noreferrer">open image ↗</a>` +
        `<button type="button" class="orr-lb-close" aria-label="close">✕</button></div>` +
      (multi ? `<button type="button" class="orr-lb-prev" aria-label="previous">‹</button>` : "") +
      `<img id="orr-lb-img" alt="" draggable="false">` +
      (multi ? `<button type="button" class="orr-lb-next" aria-label="next">›</button>` : "") +
      (caps.some((c) => c && (c.caption || c.link)) ? `<div id="orr-lb-caption" aria-live="polite"></div>` : "");
    document.body.appendChild(lb);
    document.documentElement.classList.add("orr-lb-open");
    lightboxRender();
    const img = document.getElementById("orr-lb-img");
    img.addEventListener("wheel", (e) => {
      e.preventDefault();
      const s = lightboxState; if (!s) return;
      // Ctrl+wheel zooms — browsers also report a trackpad pinch gesture as a
      // wheel event with ctrlKey set, so this covers both. Plain scroll (mouse
      // wheel or a two-finger swipe) pans a zoomed-in image instead, matching
      // how most image/PDF viewers split the two gestures — otherwise there
      // was no way to pan via scroll at all, only click-drag.
      if (e.ctrlKey) {
        s.scale = Math.min(8, Math.max(1, s.scale * (e.deltaY < 0 ? 1.15 : 1 / 1.15)));
        if (s.scale === 1) { s.tx = 0; s.ty = 0; }
      } else if (s.scale > 1) {
        s.tx -= e.deltaX;
        s.ty -= e.deltaY;
      }
      lightboxRender();
    }, { passive: false });
    let dragging = false, moved = false, sx = 0, sy = 0, ox = 0, oy = 0;
    img.addEventListener("click", (e) => {
      e.stopPropagation();
      if (moved) { moved = false; return; } // this click ended a pan-drag → don't toggle zoom
      const s = lightboxState; if (!s) return;
      s.scale = s.scale > 1 ? 1 : 2; s.tx = 0; s.ty = 0; lightboxRender();
    });
    img.addEventListener("mousedown", (e) => {
      if (!lightboxState || lightboxState.scale <= 1) return;
      dragging = true; moved = false; sx = e.clientX; sy = e.clientY; ox = lightboxState.tx; oy = lightboxState.ty; e.preventDefault();
    });
    lightboxDragMove = (e) => {
      if (!dragging || !lightboxState) return;
      if (Math.abs(e.clientX - sx) + Math.abs(e.clientY - sy) > 3) moved = true;
      lightboxState.tx = ox + (e.clientX - sx); lightboxState.ty = oy + (e.clientY - sy); lightboxRender();
    };
    lightboxDragUp = () => { dragging = false; };
    window.addEventListener("mousemove", lightboxDragMove);
    window.addEventListener("mouseup", lightboxDragUp);
    lb.addEventListener("click", (e) => {
      if (moved) { moved = false; return; } // a drag that ended on the backdrop → don't close
      if (e.target.closest(".orr-lb-prev")) { lightboxTo(-1); return; }
      if (e.target.closest(".orr-lb-next")) { lightboxTo(1); return; }
      // #orr-lb-open is an id, not a class — html.orr-lb-open (the "lightbox is
      // open" marker, toggled below) is an ancestor of every element on the
      // page while open, so a `.orr-lb-open` CLASS selector here matched that
      // instead and swallowed every click inside the lightbox, close button
      // included, before it ever reached the logic below.
      if (e.target.closest("#orr-lb-open")) return; // let the link open
      if (e.target.closest(".orr-lb-close") || e.target === lb || e.target.closest(".orr-lb-bar")) closeLightbox();
    });
    lightboxKey = (e) => {
      if (!lightboxState) return;
      if (e.key === "Escape") { closeLightbox(); e.preventDefault(); e.stopPropagation(); }
      else if (e.key === "ArrowRight") { lightboxTo(1); e.preventDefault(); e.stopPropagation(); }
      else if (e.key === "ArrowLeft") { lightboxTo(-1); e.preventDefault(); e.stopPropagation(); }
    };
    document.addEventListener("keydown", lightboxKey, true);
  }

  // ---- RES-style hover preview (peek an image/gif without clicking) ----
  let hoverImgTimer = null;
  let hoverImgWant = null; // the picture the pointer is waiting on (shown when it loads)
  function hideHoverImg() {
    clearTimeout(hoverImgTimer);
    hoverImgWant = null;
    peekPending = null;
    const el = document.getElementById("orr-hoverimg");
    if (el) el.style.display = "none";
    const pk = document.getElementById("orr-hoverpost");
    if (pk) pk.style.display = "none";
    peekFor = null;
  }
  function positionHoverImg(el, x, y) {
    const vw = window.innerWidth, vh = window.innerHeight;
    const w = el.offsetWidth || 400, h = el.offsetHeight || 300;
    let left = x + 18; if (left + w > vw - 8) left = x - w - 18; if (left < 8) left = 8;
    let top = y - h / 2; if (top < 8) top = 8; if (top + h > vh - 8) top = Math.max(8, vh - h - 8);
    el.style.left = left + "px"; el.style.top = top + "px";
  }
  function hoverPreviewSrc(thing, onThumb) {
    if (!thing) return null;
    const gi = thing.querySelector(".expando .orr-gimg, .expando img.preview, .expando-container img");
    if (gi && gi.getAttribute("src")) return gi.getAttribute("src"); // image / gallery posts
    // Every other post with a thumbnail (a link's preview, a video's poster): hovering the
    // thumbnail itself zooms it — not the title, which would pop up pictures all down a list.
    const z = onThumb ? thing.querySelector(":scope > a.thumbnail[data-orr-zoom]") : null;
    const u = z ? z.getAttribute("data-orr-zoom") : "";
    return /^https:\/\//.test(u) ? u : null;
  }
  // Search results: hovering a result's picture or title peeks at the post — its text,
  // its picture, where a link post points. Logged in, the row's hidden expando has it;
  // logged out, the results carry none of it, so the post is fetched (just the post, see
  // fetchPostOnly) and kept for the next hover.
  let peekFor = null, peekPending = null; // the post shown / waiting out the hover delay
  function onSearchPage() { return !!document.body && document.body.classList.contains("search-page"); }
  function peekFromRow(thing) {
    const md = thing.querySelector(".expando .md");
    const a = thing.querySelector("a.title");
    const href = (a && a.getAttribute("href")) || "";
    return postPeekHtml({
      img: hoverPreviewSrc(thing) || "",
      video: !!thing.querySelector(".expando video, .expando .orr-video"),
      link: /^https?:\/\//i.test(href) && !/^https?:\/\/([a-z0-9-]+\.)?(reddit\.com|redd\.it)\//i.test(href) ? href : "",
      html: md ? md.outerHTML : "",
    });
  }
  function peekHtmlFor(thing) {
    if (!noJson() || thing.querySelector(".expando")) return Promise.resolve(peekFromRow(thing));
    const p = postOnlyCached(thing.getAttribute("data-permalink") || "");
    return p ? p.then((d) => postPeekHtml(postPeekParts(d)), () => postPeekHtml(null)) : Promise.resolve(postPeekHtml(null));
  }
  // Just a post (see fetchPostOnly), once per post: the search peek and a listing's
  // "text the feed left out" both use it. A failed fetch is forgotten, to retry later.
  const postOnlyCache = new Map(); // permalink → Promise<t3 data | null>
  function postOnlyCached(path) {
    if (!/^\/(r|user)\/[^/]+\/comments\/[a-z0-9]+\//i.test(path)) return null;
    if (postOnlyCache.has(path)) return postOnlyCache.get(path);
    const p = fetchPostOnly(path);
    p.catch(() => postOnlyCache.delete(path));
    // (today's data, asked anyway: the "read" and "saved" pages' answers too, without asking again)
    p.then((d) => { if (d && d.name) noteCheckedPost(d); }, () => {});
    postOnlyCache.set(path, p);
    if (postOnlyCache.size > 150) postOnlyCache.delete(postOnlyCache.keys().next().value);
    return p;
  }

  // An image / gallery / video post from a logged-out feed may have text the feed left
  // out. Once its preview is open and on screen (so "show images" doesn't fetch every
  // post on the page at once), fetch the post and add the text under the media, the way
  // old reddit-style expandos show a media post's own text.
  // Run fn once el is open and near the screen.
  let onScreenObserver = null;
  const onScreenFns = new WeakMap();
  function whenOnScreen(el, fn) {
    if (typeof IntersectionObserver === "undefined") { fn(); return; }
    if (!onScreenObserver) {
      onScreenObserver = new IntersectionObserver((entries) => entries.forEach((en) => {
        if (!en.isIntersecting || en.target.style.display === "none") return;
        onScreenObserver.unobserve(en.target);
        const f = onScreenFns.get(en.target);
        onScreenFns.delete(en.target);
        if (f) f();
      }), { rootMargin: "200px" });
    }
    onScreenFns.set(el, fn);
    onScreenObserver.observe(el);
  }
  // ---- interactive Reddit apps (Devvit) ----
  // A post's app (see postExpandoContent): once its spot is shown and near the screen — or, in a
  // listing, ahead of that, so its preview opens at once (startAppAhead) — put
  // Reddit's own element back — <devvit2-custom-post><devvit2-surface init style> — after the
  // faceplate-loader that loads Reddit's code for it (already loaded when the page was the
  // app's own to begin with; a page reached in-page may not have it). Reddit's code starts the
  // app there; if it hasn't taken the element in APP_START_MS, the "open it on Reddit" note
  // shows instead. (Reddit's element definitions take the elements once they're in the page.)
  const APP_START_MS = 15000;
  // Reddit's app elements are styled with Reddit's design variables (--rem16,
  // --color-neutral-background…: 600-odd, set on <html> by Reddit's own stylesheet), which the
  // rebuild removes — the app's expanded view then had no background behind its title bar.
  // They're read off the page just before that stylesheet goes (saveRedditTokens, from
  // replaceBody) and given back inside .orr-app only, where they can't touch the old reddit
  // page around it.
  let redditTokens = "";
  function saveRedditTokens() {
    if (redditTokens) return;
    try {
      const cs = getComputedStyle(document.documentElement);
      const decl = [];
      for (let i = 0; i < cs.length; i++) {
        const n = cs[i];
        if (!n.startsWith("--") || n.startsWith("--orr")) continue;
        const v = cs.getPropertyValue(n).trim();
        if (v && !/[{};<]/.test(v)) decl.push(n + ":" + v);
      }
      if (decl.length > 100) redditTokens = ".orr-app{" + decl.join(";") + "}"; // (else Reddit's stylesheet wasn't in yet)
    } catch (e) { /* no computed style: the app goes without */ }
  }
  function applyRedditTokens() {
    if (!redditTokens || document.getElementById("orr-app-tokens")) return;
    const st = document.createElement("style");
    st.id = "orr-app-tokens"; // (an orr- id: kept by purgeNativeCss)
    st.textContent = redditTokens;
    (document.head || document.documentElement).appendChild(st);
  }
  function mountApps(scope) {
    (scope || document).querySelectorAll(".orr-app[data-orr-app-init]:not([data-orr-app-mounted])").forEach((box) => {
      box.setAttribute("data-orr-app-mounted", "");
      whenOnScreen(box, () => mountApp(box));
      watchAppAhead(box);
    });
  }
  function mountApp(box) {
    if (box.hasAttribute("data-orr-app-started")) return; // (started ahead)
    box.setAttribute("data-orr-app-started", "");
    applyRedditTokens();
    const at = (n) => box.getAttribute(n) || "";
    const name = at("data-orr-app-loader"), src = at("data-orr-app-loader-src");
    const make = (tag, attrs) => {
      const el = document.createElement(tag);
      Object.keys(attrs).forEach((k) => { if (attrs[k]) el.setAttribute(k, attrs[k]); });
      return el;
    };
    let loader = name ? Array.from(document.querySelectorAll("faceplate-loader")).find((l) => l.getAttribute("name") === name) : null;
    const ownLoader = !loader && name && src ? make("faceplate-loader", { name, src, loading: "eager", "data-prefix": at("data-orr-app-loader-prefix") }) : null;
    loader = loader || ownLoader;
    const surface = make("devvit2-surface", { slot: "surface", "data-post-click-location": "devvit-surface", style: at("data-orr-app-style"), init: at("data-orr-app-init") });
    const post = make("devvit2-custom-post", {});
    post.appendChild(surface);
    box.textContent = "";
    if (ownLoader) box.appendChild(ownLoader);
    box.appendChild(post);
    // Not started in time: the note, or — its preview still closed — back as it was, to try again
    // when it's opened. Counted from when the preview was opened: Reddit's own scripts may only
    // just be arriving when it's started ahead.
    const expando = box.closest(".expando"), closed = () => !!expando && expando.style.display === "none";
    const began = Date.now();
    let openedAt = 0;
    const check = () => {
      if (!surface.isConnected || surface.matches(":defined")) return;
      if (closed()) {
        if (Date.now() - began > APP_START_MS) { resetApp(box); box.setAttribute("data-orr-app-late", ""); return; }
      } else {
        openedAt = openedAt || Date.now();
        // Reddit's own code isn't on this page at all (the loader never comes alive: the page Reddit
        // sent was its bot check, say): nothing will start the app, so don't keep the reader waiting
        const wait = loader && !loader.matches(":defined") ? 4000 : APP_START_MS;
        if (Date.now() - openedAt > wait) {
          const note = box.nextElementSibling;
          if (note && note.classList.contains("orr-app-note")) note.hidden = false;
          box.remove();
          return;
        }
      }
      setTimeout(check, 500);
    };
    setTimeout(check, 0);
  }
  // An app whose preview is closed, put back as it was before it was started.
  function resetApp(box) {
    const expando = box.closest(".expando");
    if (expando) { expando.classList.remove("orr-app-ahead"); expando.inert = false; }
    box.textContent = "";
    box.removeAttribute("data-orr-app-started");
    whenOnScreen(box, () => mountApp(box)); // (when it's opened)
  }

  // Starting an app takes seconds: Reddit's code for apps, then the app's own page. Started only
  // when its preview was opened, that's how long it stayed blank (2026-12-25,
  // r/AlignmentChartFills' charts). So in a listing the apps of the posts on screen are started
  // while their previews are closed, a few at a time, and the one you point at right away: hidden,
  // at the size they'll have (.orr-app-ahead), so opening one only has to show it. (Its box isn't
  // moved in the page, which would load it again.) Only so many are kept: past that, one you've
  // scrolled away from makes room.
  const APPS_AHEAD_LOADING = 3, APPS_AHEAD_MAX = 12;
  let appsAheadObserver = null, appsAheadTimer = 0;
  const appRowsNear = new WeakSet(), appsAheadLoading = new Set();
  const appToStart = (thing) => thing.querySelector(":scope > .entry > .expando > .orr-app[data-orr-app-mounted]:not([data-orr-app-started])");
  function watchAppAhead(box) {
    const thing = box.closest(".thing.link"), expando = box.closest(".expando");
    if (!thing || !expando || expando.style.display !== "none" || typeof IntersectionObserver === "undefined") return;
    if (navigator.connection && navigator.connection.saveData) return;
    if (!appsAheadObserver) {
      appsAheadObserver = new IntersectionObserver((entries) => {
        entries.forEach((en) => { if (en.isIntersecting) appRowsNear.add(en.target); else appRowsNear.delete(en.target); });
        startAppsAhead();
      }, { rootMargin: "150px" });
    }
    appsAheadObserver.observe(thing);
  }
  function startAppsAhead() {
    clearTimeout(appsAheadTimer);
    appsAheadTimer = setTimeout(() => { // (a moment later: rows only scrolled past aren't started)
      appsAheadLoading.forEach((box) => { if (!box.isConnected) appsAheadLoading.delete(box); });
      for (const thing of document.querySelectorAll("#siteTable .thing.link")) {
        if (appsAheadLoading.size >= APPS_AHEAD_LOADING) return; // (the next when one's in)
        const box = appRowsNear.has(thing) && appToStart(thing);
        if (box && !box.hasAttribute("data-orr-app-late") && !startAppAhead(thing)) return;
      }
    }, 300);
  }
  // An app that takes the keyboard focus as it loads (Chromium lets a frame do that even hidden
  // and inert) would swallow what you're typing, or the page's shortcuts: give it straight back.
  let focusGuarded = false;
  function guardFocus() {
    if (focusGuarded) return;
    focusGuarded = true;
    const hidden = (el) => !!(el && el.closest && el.closest(".orr-app-ahead"));
    let last = document.activeElement;
    document.addEventListener("focusin", (e) => { if (!hidden(e.target)) last = e.target; });
    document.addEventListener("focusout", () => setTimeout(() => { const a = document.activeElement; if (!a || a === document.body) last = null; }, 0));
    window.addEventListener("blur", () => setTimeout(() => {
      const a = document.activeElement;
      if (!hidden(a)) return;
      a.blur();
      window.focus();
      if (last && last.isConnected && last !== document.body) last.focus({ preventScroll: true });
    }, 0));
  }
  function startAppAhead(thing) {
    const box = appToStart(thing), expando = box && box.parentNode;
    if (!box || expando.style.display !== "none") return false;
    const ahead = document.querySelectorAll(".expando.orr-app-ahead");
    if (ahead.length >= APPS_AHEAD_MAX) {
      const far = Array.from(ahead).find((x) => !appRowsNear.has(x.closest(".thing.link")));
      if (!far) return false;
      resetApp(far.querySelector(".orr-app"));
    }
    expando.style.setProperty("--orr-app-w", expando.parentNode.clientWidth + "px");
    expando.classList.add("orr-app-ahead");
    expando.inert = true;
    guardFocus();
    mountApp(box);
    // its frame's in (or it's taking long): the next one's turn
    appsAheadLoading.add(box);
    const done = () => { if (appsAheadLoading.delete(box)) startAppsAhead(); };
    const surface = box.querySelector("devvit2-surface"), t0 = Date.now();
    const find = () => {
      if (!appsAheadLoading.has(box)) return;
      const frame = surface.shadowRoot && surface.shadowRoot.querySelector("iframe");
      if (frame) frame.addEventListener("load", done, { once: true });
      else if (surface.isConnected && Date.now() - t0 < 6000) setTimeout(find, 200);
    };
    find();
    setTimeout(done, 6000);
    return true;
  }

  // Open or close a post's preview (its expando button's). Opening shows a spoiler/NSFW
  // picture unblurred too, however it's opened (its button, "show images", a subreddit's
  // auto-expand): opening one is a deliberate "show me" (issue #7).
  function setExpando(expBtn, open) {
    const entry = expBtn.closest(".entry");
    const expando = entry ? entry.querySelector(":scope > .expando") : null;
    expBtn.classList.toggle("collapsed", !open);
    expBtn.classList.toggle("expanded", open);
    expBtn.setAttribute("aria-expanded", open ? "true" : "false");
    expBtn.setAttribute("aria-label", open ? "collapse" : "expand");
    if (!expando) return;
    if (open && expando.classList.contains("orr-app-ahead")) { expando.classList.remove("orr-app-ahead"); expando.inert = false; } // (started ahead: just show it)
    expando.style.display = open ? "" : "none";
    if (!open) {
      stopHiddenMedia(expando); // display:none alone doesn't pause a <video> or silence an iframe embed
      return;
    }
    if ((expando.classList.contains("orr-spoiler") || expando.classList.contains("orr-nsfw"))) expando.classList.add("orr-revealed");
    resumeHiddenMedia(expando);
    wireRedditVideos(expando); // give the video its sound
    enhanceVideoControls(expando); // speed / loop controls + remembered prefs
    addDownloadButtons(expando);
    wireEmbedGates(expando); // now visible → fetch its oEmbed preview if the platform's already permitted
    previewOpened(expBtn.closest(".thing.link")); // what the listing left out: a media post's text, an old-reddit preview
    // Opening a preview is a deliberate "play this" action, independent of the
    // autoplay-in-feed setting — start it immediately either way.
    expando.querySelectorAll("video").forEach((v) => { v.dataset.orrWant = "play"; try { v.play().catch(() => {}); } catch (e) {} });
  }

  // A post's preview just opened: fill in what its listing left out.
  function previewOpened(thing) {
    const expando = thing && thing.querySelector(":scope > .entry > .expando");
    if (!expando) return;
    if (thing.getAttribute("data-orr-lazyexp") === "1") {
      if (!expando.firstChild) expando.innerHTML = '<div class="orr-lazy-msg">loading…</div>';
      whenOnScreen(expando, () => fillLazyExpando(thing, expando));
    } else if (thing.getAttribute("data-orr-textcheck") === "1") {
      whenOnScreen(expando, () => loadUnsentText(thing, expando));
    }
  }
  // Old-reddit HTML (combined r/a+b listings) leaves out text posts' text and full
  // galleries / videos — old reddit fetched them when a preview opened. Same here: fetch
  // the post (just the top of its page, once) and build its preview from that.
  function fillLazyExpando(thing, expando) {
    if (thing.getAttribute("data-orr-lazyexp") !== "1") return;
    thing.setAttribute("data-orr-lazyexp", "loading");
    const permalink = thing.getAttribute("data-permalink") || "";
    const p = postOnlyCached(permalink) || Promise.reject(new Error("no permalink"));
    p.then((d) => {
      thing.setAttribute("data-orr-lazyexp", "done");
      if (!expando.isConnected) return;
      const ex = d && postExpando(d);
      expando.innerHTML = ex ? ex.html : '<div class="orr-lazy-msg">nothing more to show</div>';
      const btn = thing.querySelector(":scope > .entry .expando-button");
      if (btn && ex) btn.className = "expando-button " + (btn.classList.contains("collapsed") ? "collapsed " : "expanded ") + ex.type;
      fixBodyLinks(expando);
      inlineImages(expando);
      wireRedditVideos(expando);
      enhanceVideoControls(expando);
      addDownloadButtons(expando);
      wireEmbedGates(expando);
      mountApps(expando); // (an interactive app post: its app, from the post's own page)
      if (expando.style.display !== "none") expando.querySelectorAll("video").forEach((v) => { v.dataset.orrWant = "play"; try { v.play().catch(() => {}); } catch (e) {} });
    }, () => {
      thing.setAttribute("data-orr-lazyexp", "1"); // (try again next time it opens)
      if (expando.isConnected) expando.innerHTML = `<div class="orr-lazy-msg">couldn't load this — <a href="${esc(permalink)}">open the post</a></div>`;
    });
  }
  function loadUnsentText(thing, expando) {
    if (thing.getAttribute("data-orr-textcheck") !== "1") return;
    thing.setAttribute("data-orr-textcheck", "loading");
    const p = postOnlyCached(thing.getAttribute("data-permalink") || "");
    if (!p) { thing.setAttribute("data-orr-textcheck", "done"); return; }
    p.then((d) => {
      thing.setAttribute("data-orr-textcheck", "done");
      if (!d || !d.selftext_html || !expando.isConnected || expando.querySelector(".orr-post-text")) return;
      expando.insertAdjacentHTML("beforeend", selfTextBox(d.selftext_html, "orr-post-text"));
      const box = expando.lastElementChild;
      fixBodyLinks(box);
      inlineImages(box);
    }, () => thing.setAttribute("data-orr-textcheck", "1")); // (try again next time it opens)
  }
  function fitPeek(el) {
    el.classList.remove("orr-peek-clipped");
    el.classList.toggle("orr-peek-clipped", el.scrollHeight > el.clientHeight + 2);
    positionHoverImg(el, lastMouseX, lastMouseY);
  }
  function showPostPeek(thing) {
    if (!thing || !thing.isConnected) return;
    let el = document.getElementById("orr-hoverpost");
    if (!el) { el = document.createElement("div"); el.id = "orr-hoverpost"; document.body.appendChild(el); }
    const name = thing.getAttribute("data-fullname") || "";
    if (peekFor === name) return; // (already showing / loading it: the pointer just moved within the row's link)
    peekFor = name;
    let ready = false;
    peekHtmlFor(thing).then((html) => {
      ready = true;
      if (peekFor !== name) return; // the pointer moved on
      el.innerHTML = html;
      el.style.display = "block";
      el.querySelectorAll("img").forEach((img) => img.addEventListener("load", () => {
        const box = img.closest(".orr-peek-media");
        if (box) box.classList.add("orr-peek-loaded");
        if (peekFor === name) fitPeek(el);
      }, { once: true }));
      el.querySelectorAll(".orr-peek-media img").forEach((img) => img.addEventListener("error", () => {
        img.closest(".orr-peek-media").remove(); // (an expired / missing image: just the text)
        if (!el.firstChild) el.innerHTML = '<div class="orr-peek-none">no description</div>';
        if (peekFor === name) fitPeek(el);
      }, { once: true }));
      fitPeek(el);
    });
    setTimeout(() => {
      if (ready || peekFor !== name) return;
      el.innerHTML = '<div class="orr-peek-none">loading…</div>';
      el.style.display = "block";
      fitPeek(el);
    }, 0);
  }
  // The zoom opens once its picture has loaded: one that never does (Reddit's CDN lost it:
  // 404) used to leave an empty little box by the pointer.
  function showHoverImg(src) {
    let el = document.getElementById("orr-hoverimg");
    if (!el) { el = document.createElement("div"); el.id = "orr-hoverimg"; el.innerHTML = '<img alt="">'; document.body.appendChild(el); }
    const img = el.querySelector("img");
    const reveal = () => {
      if (hoverImgWant !== src || !img.naturalWidth) return; // (the pointer moved on / nothing to show)
      el.style.display = "block";
      positionHoverImg(el, lastMouseX, lastMouseY);
    };
    hoverImgWant = src;
    if (img.getAttribute("src") !== src) {
      el.style.display = "none";
      img.onerror = () => { img.onerror = null; refreshPreviewUrl(img); }; // (a fresh URL loads → onload)
      // A small picture (a link post's preview is ~140px: the biggest the feed has) is shown
      // at least 280px wide, so hovering its 70px thumbnail still zooms in.
      img.onload = () => {
        img.style.width = img.naturalWidth && img.naturalWidth < 280 ? "280px" : "";
        reveal();
      };
      img.style.width = "";
      delete img.dataset.orrRefetched; // (the zoom's one <img> serves every picture: each gets its own retry)
      img.src = src;
    } else if (img.complete) reveal();
  }

  // ---- comment tools: OP highlight, parent links, navigator, media ----
  function nowMsNow() { return typeof Date.now === "function" ? Date.now() : 0; }

  function postAuthor() {
    const post = document.querySelector("#siteTable .thing.link");
    const a = post ? (post.getAttribute("data-author") || "").toLowerCase() : "";
    // A deleted OP/account is not a real author — don't match every [deleted] comment.
    return a === "[deleted]" || a === "[removed]" ? "" : a;
  }
  // Distinguish the submitter's (OP's) comments, like old reddit's .submitter.
  function markOP() {
    const op = postAuthor();
    if (!op) return;
    document.querySelectorAll(".thing.comment").forEach((c) => {
      if ((c.getAttribute("data-author") || "").toLowerCase() !== op) return;
      const a = c.querySelector(":scope > .entry .tagline a.author");
      if (a) a.classList.add("submitter");
    });
  }
  // The parent comment of a nested comment (null for top-level).
  function parentOf(commentThing) {
    const child = commentThing.parentElement; // .child of the parent comment
    return child ? child.closest(".thing.comment") : null;
  }
  // Add a "parent" button to nested comments (hover previews it, click jumps to it).
  function addParentLinks() {
    document.querySelectorAll(".commentarea .thing.comment").forEach((c) => {
      const buttons = c.querySelector(":scope > .entry .flat-list.buttons");
      if (!buttons || buttons.querySelector(".orr-parent")) return;
      if (!parentOf(c)) return; // top-level → no parent
      const li = document.createElement("li");
      li.innerHTML = '<a href="javascript:void(0)" class="orr-parent">parent</a>';
      const save = buttons.querySelector(":scope > .orr-save-li");
      if (save) save.insertAdjacentElement("afterend", li); // old reddit's order: permalink save parent … reply
      else buttons.appendChild(li);
    });
  }
  function flash(el) {
    el.classList.remove("orr-flash");
    void el.offsetWidth; // restart the animation
    el.classList.add("orr-flash");
  }

  // Comment navigator widget (top comments / OP / new), RES-style.
  function ensureCommentNav() {
    const onComments = !!document.querySelector(".commentarea");
    let nav = document.getElementById("orr-cnav");
    if (!onComments) { if (nav) nav.remove(); return; }
    if (nav) return;
    nav = document.createElement("div");
    nav.id = "orr-cnav";
    nav.setAttribute("role", "navigation");
    nav.setAttribute("aria-label", "comment navigator");
    nav.innerHTML =
      '<button type="button" data-nav="prev" title="previous top-level comment" aria-label="previous top-level comment">&#9650;</button>' +
      '<button type="button" data-nav="next" title="next top-level comment" aria-label="next top-level comment">&#9660;</button>' +
      '<button type="button" data-nav="op" title="next comment by OP" aria-label="next OP comment">OP</button>' +
      '<button type="button" data-nav="new" title="next new comment" aria-label="next new comment">new</button>';
    document.body.appendChild(nav);
    nav.addEventListener("click", (e) => {
      const b = e.target.closest("button");
      if (!b) return;
      const mode = b.getAttribute("data-nav");
      if (mode === "prev") jumpComment(-1, topComments());
      else if (mode === "next") jumpComment(1, topComments());
      else if (mode === "op") jumpComment(1, opComments());
      else if (mode === "new") jumpComment(1, newComments());
    });
  }
  function topComments() { return Array.from(document.querySelectorAll(".nestedlisting > .thing.comment")); }
  function opComments() {
    const op = postAuthor();
    return op ? Array.from(document.querySelectorAll(".thing.comment")).filter((c) => (c.getAttribute("data-author") || "").toLowerCase() === op) : [];
  }
  function newComments() { return Array.from(document.querySelectorAll(".thing.comment.orr-new")); }
  function jumpComment(dir, els) {
    if (!els.length) return;
    let target = null;
    if (dir > 0) target = els.find((t) => t.getBoundingClientRect().top > 4);
    else { for (let i = els.length - 1; i >= 0; i--) { if (els[i].getBoundingClientRect().top < -4) { target = els[i]; break; } } }
    if (!target) target = dir > 0 ? els[0] : els[els.length - 1];
    if (target.classList.contains("collapsed")) { const ex = target.querySelector(":scope > .entry .expand"); if (ex) ex.click(); }
    target.scrollIntoView({ block: "start", behavior: SB });
    flash(target);
    return target;
  }
  // Bulk collapse helpers (transient view state, like auto-collapse — not persisted).
  function collapseThing(thing, collapse) {
    if (!thing) return;
    thing.classList.toggle("collapsed", collapse);
    const ex = thing.querySelector(":scope > .entry .expand");
    if (ex) {
      ex.innerHTML = collapse ? "[+]" : "[&ndash;]";
      ex.setAttribute("aria-expanded", collapse ? "false" : "true");
      ex.setAttribute("aria-label", collapse ? "expand comment" : "collapse comment");
    }
    if (collapse) stopHiddenMedia(thing);
    else { resumeHiddenMedia(thing); kickReplyMores(); } // (its "load more comments" are back on the page)
  }
  function collapseAllTop() {
    const tops = topComments();
    if (!tops.length) return;
    const anyOpen = tops.some((t) => !t.classList.contains("collapsed"));
    // the thread you're reading keeps its place on screen (or, folded from inside it, comes into view)
    const here = tops.find((t) => t.getBoundingClientRect().bottom > 0);
    const before = here ? here.getBoundingClientRect().top : 0;
    tops.forEach((t) => collapseThing(t, anyOpen)); // any open → collapse all; else expand all
    // remembered for comments loaded later (scrolling to the end loads more): they come folded too
    const area = document.querySelector(".commentarea");
    if (area) area.toggleAttribute("data-orr-all-collapsed", anyOpen);
    if (here) window.scrollBy(0, here.getBoundingClientRect().top - (anyOpen && before < 0 ? 10 : before));
    syncCollapseAllLink();
  }
  function focusThread() {
    const cur = kbCurrent();
    if (!cur || !cur.classList.contains("comment")) return;
    const top = cur.closest(".nestedlisting > .thing.comment") || cur;
    topComments().forEach((t) => collapseThing(t, t !== top));
    top.scrollIntoView({ block: "start", behavior: SB });
    syncCollapseAllLink();
  }
  // A comment you just collapsed stays on screen: folding a long thread whose top is above
  // the window would otherwise leave you far down the page (issue #33; what the Reddit
  // Comment Collapser add-on does on old reddit).
  function keepOnScreen(thing) {
    const top = thing.getBoundingClientRect().top;
    if (top < 0) window.scrollTo({ top: window.scrollY + top - 10, behavior: SB });
  }
  // The "collapse all" link next to the comment sort: says what a click will do.
  function syncCollapseAllLink() {
    const a = document.querySelector(".commentarea a.orr-collapse-all");
    if (!a) return;
    const tops = topComments();
    const anyOpen = tops.some((t) => !t.classList.contains("collapsed"));
    const label = anyOpen ? "collapse all" : "expand all";
    let changed = false;
    if (a.textContent !== label) { a.textContent = label; changed = true; }
    if (a.parentElement && a.parentElement.hidden !== !tops.length) { a.parentElement.hidden = !tops.length; changed = true; }
    fitSortBar(changed);
  }
  // The comment sort bar stays on one row: ours lists every sort plus "collapse all", far
  // longer than old reddit's "sorted by: best ▾", so where even the comment column can't
  // hold it (zoomed far in, a big font size), its text shrinks to fit rather than wrapping
  // "collapse all" or a sort onto a second line. Refits when the bar's width changes
  // (zoom, window size, a subreddit's style arriving) or its link's label does.
  let sortBarRO = null, sortBarSeen = null, sortBarW = -1;
  function fitSortBar(force) {
    const bar = document.querySelector(".commentarea > .menuarea");
    if (!bar) return;
    if (bar !== sortBarSeen) {
      sortBarSeen = bar;
      sortBarW = -1;
      if (typeof ResizeObserver === "function") {
        if (!sortBarRO) sortBarRO = new ResizeObserver(() => fitSortBar(false));
        sortBarRO.disconnect();
        sortBarRO.observe(bar);
      }
    }
    // computed widths are CSS px inside any font-size zoom on the comment area, like the probe's
    const cs = getComputedStyle(bar);
    let room = parseFloat(cs.width);
    if (cs.boxSizing === "border-box") {
      room -= parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight) + parseFloat(cs.borderLeftWidth) + parseFloat(cs.borderRightWidth);
    }
    if (!(room > 0)) return;
    if (!force && Math.abs(room - sortBarW) < 0.5) return;
    sortBarW = room;
    bar.style.fontSize = "small"; // the size it's built with
    const probe = document.createElement("span"); // the bar's text on one line, unseen
    probe.style.cssText = "position:absolute;visibility:hidden;white-space:nowrap;left:0;top:0";
    bar.childNodes.forEach((n) => probe.appendChild(n.cloneNode(true)));
    bar.appendChild(probe);
    const need = parseFloat(getComputedStyle(probe).width);
    probe.remove();
    if (!(need > room - 1)) return;
    const px = parseFloat(getComputedStyle(bar).fontSize) * (room - 2) / need;
    // never under 8px as shown: the font size setting zooms the comment area (6px there at 200% shows as 12px)
    const de = document.documentElement;
    const zoom = de.classList.contains("orr-custom-font") ? parseFloat(getComputedStyle(de).getPropertyValue("--orr-font-scale")) || 1 : 1;
    bar.style.fontSize = Math.max(8 / zoom, Math.floor(px * 10) / 10) + "px";
  }
  // Top-level comments added after "collapse all" (more loaded at the end of the page)
  // arrive folded like the rest; ones the reader opened since stay open.
  function foldNewTopComments() {
    const area = document.querySelector(".commentarea");
    const all = !!area && area.hasAttribute("data-orr-all-collapsed");
    topComments().forEach((t) => {
      if (t.hasAttribute("data-orr-top")) return;
      t.setAttribute("data-orr-top", "1");
      if (all) collapseThing(t, true);
    });
    syncCollapseAllLink();
  }

  // ---- thread lines (issue #33) ----
  // Click the line along a comment's left side — below its vote arrows, down the dotted
  // line its replies hang from — to collapse it with all its replies; an outer line folds a
  // parent without scrolling back up to its [–]. (Issue #33's reporter did this on old reddit
  // with the Reddit Comment Collapser add-on, which doesn't work on the rebuilt page.) The
  // line lights up under the pointer.
  function threadLineAt(e) {
    const t = e.target;
    if (!t || !t.closest || t.closest("a, button, input, textarea, select, label, .midcol, .entry")) return null;
    // The pointer can be on a reply's own left edge while it's on its parent's line (a
    // subreddit style that drops the replies' indent puts them flush against it): try the
    // comment under the pointer, then each comment it's a reply to.
    for (let c = t.closest(".nestedlisting .thing.comment"); c; c = c.parentElement && c.parentElement.closest(".nestedlisting .thing.comment")) {
      const hit = c.classList.contains("collapsed") ? null : threadLineOf(c, e);
      if (hit) return hit;
    }
    return null;
  }
  function threadLineOf(c, e) {
    const child = c.querySelector(":scope > .child");
    const entry = c.querySelector(":scope > .entry");
    const mid = c.querySelector(":scope > .midcol");
    if (!child || !entry) return null;
    const cr = c.getBoundingClientRect();
    const x = child.getBoundingClientRect().left; // where the dotted line runs
    const top = (mid ? mid.getBoundingClientRect().bottom : cr.top + 30) + 4;
    const left = Math.max(cr.left, x - 8), right = Math.min(entry.getBoundingClientRect().left - 2, x + 8);
    if (e.clientX < left || e.clientX > right || e.clientY < top || e.clientY > cr.bottom) return null;
    return { thing: c, x, top, bottom: cr.bottom };
  }
  let tlineEl = null;
  function showThreadLine(hit) {
    const root = document.documentElement;
    if (!hit) {
      if (tlineEl) tlineEl.style.display = "none";
      root.classList.remove("orr-tline-hot");
      return;
    }
    if (!tlineEl || !tlineEl.isConnected) {
      tlineEl = document.getElementById("orr-tline") || document.createElement("div");
      tlineEl.id = "orr-tline";
      document.body.appendChild(tlineEl);
    }
    const top = Math.max(0, hit.top), bottom = Math.min(window.innerHeight, hit.bottom);
    tlineEl.style.cssText = `display:block;left:${hit.x}px;top:${top}px;height:${Math.max(0, bottom - top)}px`;
    root.classList.add("orr-tline-hot");
  }
  let tlineMove = null;
  function onThreadLineMove(e) {
    if (!active) return;
    const pending = tlineMove;
    tlineMove = e;
    if (pending) return; // one hit test per frame
    requestAnimationFrame(() => {
      const ev = tlineMove;
      tlineMove = null;
      showThreadLine(ev && document.querySelector(".commentarea") ? threadLineAt(ev) : null);
    });
  }

  // Expand media links inside comment bodies (RES "show images" for comments):
  // youtube/redgifs/streamable/imgur/direct video via externalMediaExpando, and
  // v.redd.it links via the DASH manifest (with synced audio).
  function expandCommentMedia(scope) {
    const root = scope && scope.querySelectorAll ? scope : document;
    let links;
    try { links = root.querySelectorAll(".commentarea .md a[href], .commentarea .usertext-body a[href]"); } catch (e) { return; }
    for (const a of links) {
      if (a.dataset.orrMedia) continue;
      // A preview this put in carries its own link to the same post ("open on Bluesky
      // instead", then the card's "View on Bluesky"; Twitter/X, Giphy and Imgur too). This
      // runs again over the whole page whenever more comments load, and expanded that link
      // as well: a preview inside the preview, one level deeper per load (issue #35,
      // r/spacex's Starship thread).
      if (a.closest(".orr-inline-media")) continue;
      if (a.classList.contains("orr-dl") || a.closest(".orr-inline-img")) continue; // (a picture's/video's own download button: see inlineImages)
      if (a.querySelector("img, video")) continue; // already shows its media inline
      const href = a.getAttribute("href") || "";
      const ext = externalMediaExpando(href);
      // A PDF stays a plain link in a comment: opened inline it's a window-tall frame per
      // link (a reading list of PDFs became screens of empty boxes when the sites refused
      // framing). Posts still preview a PDF behind their expando button.
      if (ext && ext.pdf) continue;
      if (ext) {
        a.dataset.orrMedia = "1";
        const wrap = document.createElement("div");
        wrap.className = "orr-inline-media";
        wrap.innerHTML = ext.html;
        a.insertAdjacentElement("afterend", wrap);
        continue;
      }
      // (logged in, a video uploaded into a comment is a link to its player page:
      //  https://reddit.com/link/<comment id>/video/<video id>/player)
      const vm = /^https?:\/\/v\.redd\.it\/([A-Za-z0-9]+)/i.exec(href) ||
        /^https?:\/\/(?:www\.)?reddit\.com\/link\/[A-Za-z0-9]+\/video\/([A-Za-z0-9]+)\/player\/?$/i.exec(href);
      if (vm) { a.dataset.orrMedia = "1"; buildVredditInto(a, "https://v.redd.it/" + vm[1]); }
    }
  }
  async function buildVredditInto(anchor, base) {
    try {
      const res = await fetch(base + "/DASHPlaylist.mpd", { credentials: "omit" });
      if (!res.ok) return;
      const xml = await res.text();
      const all = [];
      const re = /<BaseURL>([^<]+)<\/BaseURL>/gi;
      let m;
      while ((m = re.exec(xml))) all.push(m[1]);
      const vids = all.filter((u) => !/audio/i.test(u));
      vids.sort((x, y) => (parseInt((y.match(/(\d+)/) || [])[1] || "0", 10)) - (parseInt((x.match(/(\d+)/) || [])[1] || "0", 10)));
      const vfile = vids[0];
      if (!vfile) return;
      const vurl = /^https?:/i.test(vfile) ? vfile : base + "/" + vfile;
      const wrap = document.createElement("div");
      wrap.className = "orr-inline-media";
      wrap.innerHTML =
        '<div class="expando-container"><video class="reddit-video" controls preload="metadata" data-dash-url="' +
        esc(base + "/DASHPlaylist.mpd") +
        '" width="480"><source src="' + esc(vurl) + '"></video></div>';
      if (anchor.isConnected) { anchor.insertAdjacentElement("afterend", wrap); wireRedditVideos(wrap); }
    } catch (e) { /* leave the link as-is */ }
  }

  // Load a truncated "continue this thread" stub inline via the comment permalink.
  async function continueThread(el) {
    if (el.dataset.orrLoading) return;
    const parentId = el.getAttribute("data-parent"); // t1_xxx
    const linkId = el.getAttribute("data-link");
    const post = document.querySelector("#siteTable .thing.link");
    const permalink = post && post.getAttribute("data-permalink");
    if (!parentId || !permalink) { el.textContent = "(continue this thread — open the comment's permalink)"; return; }
    el.dataset.orrLoading = "1";
    el.textContent = "loading continued thread…";
    const cid = parentId.replace(/^t1_/, "");
    const url = location.origin + permalink.replace(/\/$/, "") + "/" + cid + "/.json?raw_json=1&limit=200";
    try {
      const res = await redditFetch(url);
      if (!res.ok) throw new Error("HTTP " + res.status);
      const data = await res.json();
      const comments = (data[1] && data[1].data && data[1].data.children) || [];
      const parent = comments[0] && comments[0].data;
      const kids = parent && parent.replies && parent.replies.data ? parent.replies.data.children : [];
      const wrap = el.parentElement; // .morecomments, sitting in the parent's .child
      if (!wrap || !wrap.parentNode || !kids.length) { el.textContent = "(nothing more to load)"; return; }
      const tmp = document.createElement("div");
      tmp.innerHTML = buildCommentTree(kids, linkId, nowMsNow());
      const added = [];
      while (tmp.firstElementChild) { added.push(tmp.firstElementChild); wrap.parentNode.insertBefore(tmp.firstElementChild, wrap); }
      wrap.remove();
      enhanceComments(document);
      flagNewComments(document);
      foldLoadedComments(added);
      clampReadBodies();
      observeMores();
    } catch (e) {
      el.dataset.orrLoading = "";
      el.textContent = "continue this thread — failed, click to retry";
    }
  }

  // A preview that's open from the start (the post on its own thread page) but still has to be
  // fetched (an app post from Reddit's JSON: markJsonApp): fetch it now.
  function fillShownLazy(scope) {
    (scope || document).querySelectorAll('.thing.link[data-orr-lazyexp="1"]').forEach((thing) => {
      const ex = thing.querySelector(":scope > .entry > .expando");
      if (ex && ex.style.display !== "none") previewOpened(thing);
    });
  }

  function enhanceComments(scope) {
    if (!document.querySelector(".commentarea")) return;
    mountApps(scope || document); // (the post's app, if it is one)
    fillShownLazy(scope || document); // (…or an app post from the JSON, whose app comes from the page)
    fixBodyLinks(scope || document);
    applyLoginState(scope || document);
    markOP();
    addParentLinks();
    ensureCommentNav();
    applyCollapsedState();
    autoCollapseBots();
    foldNewTopComments();
    expandCommentMedia(scope || document);
    addDownloadButtons(scope || document);
    wireEmbedGates(scope || document);
  }

  // Auto-collapse AutoModerator / bot comments (heuristic: AutoModerator or a name
  // ending in "bot" / "-bot").
  const BOT_AUTHORS = ["automoderator"];
  function autoCollapseBots() {
    if (!autoCollapseBotsOn) return;
    document.querySelectorAll(".commentarea .thing.comment:not([data-orr-botchecked])").forEach((c) => {
      c.setAttribute("data-orr-botchecked", "1");
      const author = (c.getAttribute("data-author") || "").toLowerCase();
      const isBot = BOT_AUTHORS.indexOf(author) >= 0 || /[-_]?bot$/.test(author);
      if (isBot && !c.classList.contains("collapsed")) {
        c.classList.add("collapsed");
        const ex = c.querySelector(":scope > .entry .expand");
        if (ex) { ex.innerHTML = "[+]"; ex.setAttribute("aria-expanded", "false"); ex.setAttribute("aria-label", "expand comment"); }
      }
    });
  }

  // Autoplay reddit videos/gifs in listings as they scroll into view, and pause
  // them again once they scroll out (RES). Sound is governed by the same global
  // mute toggle as every other video (orrVideoMuted, defaults muted) — no special
  // casing here. Stays observing (doesn't unobserve after the first trigger) so
  // it can re-pause/re-play across repeated scroll in/out.
  let autoplayObserver = null;
  function autoplayMedia(scope) {
    if (!autoplayOn || typeof IntersectionObserver === "undefined") return;
    if (document.querySelector(".commentarea")) return; // listings only
    const root = scope && scope.querySelectorAll ? scope : document;
    if (!autoplayObserver) {
      autoplayObserver = new IntersectionObserver((entries) => {
        // Re-check the LIVE setting, not just its value when each element was
        // first observed — the observer itself is a singleton that's never
        // torn down, so without this, posts observed while autoplay was on
        // would keep autoplaying forever after the setting is turned back off.
        if (!autoplayOn) return;
        entries.forEach((en) => {
          const btn = en.target;
          const entry = btn.closest(".entry");
          if (en.isIntersecting) {
            if (btn.classList.contains("collapsed")) btn.click(); // expand (also starts it — see the expando click handler)
            const v = entry && entry.querySelector(":scope > .expando video");
            if (v) { v.dataset.orrWant = "play"; try { v.play().catch(() => {}); } catch (e) {} }
          } else {
            const v = entry && entry.querySelector(":scope > .expando video");
            if (v) { v.dataset.orrWant = "pause"; try { v.pause(); } catch (e) {} }
          }
        });
      }, { rootMargin: "0px" });
    }
    root.querySelectorAll(".thing.link .expando-button.video:not([data-orr-ap]), .thing.link .expando-button.video-muted:not([data-orr-ap])").forEach((b) => {
      b.setAttribute("data-orr-ap", "1");
      autoplayObserver.observe(b);
    });
  }

  // Download buttons on expanded images and videos.
  function dlLink(url, kind) {
    const a = document.createElement("a");
    a.className = "orr-dl";
    a.href = url;
    a.setAttribute("download", "");
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    a.textContent = "⤓";
    a.title = "download " + kind + (kind === "video" ? " (video only — reddit stores audio separately)" : "");
    a.setAttribute("aria-label", "download " + kind);
    a.addEventListener("click", (e) => e.stopPropagation());
    return a;
  }
  function addDownloadButtons(scope) {
    const root = scope && scope.querySelectorAll ? scope : document;
    root.querySelectorAll(".expando .preview:not([data-orr-dl]), .orr-inline-img img:not([data-orr-dl])").forEach((img) => {
      img.dataset.orrDl = "1";
      const wrap = img.closest(".orr-resizable, .orr-inline-img") || img.parentNode;
      if (!wrap) return;
      if (!wrap.style.position) wrap.style.position = "relative";
      wrap.appendChild(dlLink(img.currentSrc || img.src, "image"));
    });
    root.querySelectorAll(".orr-video-wrap:not([data-orr-dl])").forEach((w) => {
      w.dataset.orrDl = "1";
      const v = w.querySelector("video");
      const src = v && (v.currentSrc || (v.querySelector("source") && v.querySelector("source").src));
      if (src) w.appendChild(dlLink(src, "video"));
    });
    hideVideoControls(root);
  }

  // A video's own controls (play/pause bar, Firefox's big play button) show only
  // while the pointer is over it, like the download button — they're browser UI,
  // so CSS can't hide them; the `controls` attribute is toggled instead (see the
  // hover listeners in wireEnhancements). Videos without controls (GIF-style
  // loops) are left alone.
  function hideVideoControls(scope) {
    const root = scope && scope.querySelectorAll ? scope : document;
    root.querySelectorAll("video[controls]:not([data-orr-hc]):not([data-orr-vctl])").forEach((v) => {
      v.dataset.orrHc = "1";
      if (!v.hasAttribute("tabindex")) v.setAttribute("tabindex", "0"); // (still reachable with Tab: see the focus listeners)
      if (!v.matches(":hover")) v.controls = false;
    });
  }
  function hoverVideo(el) {
    if (!el || !el.closest) return null;
    const wrap = el.closest(".orr-video-wrap");
    if (wrap) return wrap.classList.contains("orr-vhas") ? null : wrap.querySelector("video[data-orr-hc]"); // (ours has its own bar)
    return el.matches("video[data-orr-hc]:not([data-orr-vctl])") ? el : null;
  }

  // ---- issue #6: recent subs, favorites bar, sort memory, other discussions,
  //      quick switcher, scroll restore ----
  const scrollPositions = {};
  let pendingScrollRestore = null;
  function scrollKey() { return location.pathname + location.search; }

  function rememberSub(sub) {
    if (!trackRecentSubsOn) return;
    if (!sub || /[+\-]/.test(sub) || sub === "all" || sub === "popular") return;
    putRecentSub(sub);
  }
  function rememberCommentSort(sub, sort) {
    if (!sub || !sort) return;
    if (!dataCache.commentSorts) dataCache.commentSorts = {};
    if (dataCache.commentSorts[sub.toLowerCase()] === sort) return;
    putRecord("commentSorts", sub.toLowerCase(), sort);
  }
  // Fill the header subreddit shortcut bar from favorites (if set) + recent subs.
  function patchSrBar() {
    const bar = document.querySelector("#sr-header-area #sr-bar");
    if (!bar) return;
    const fav = (dataCache.favoriteSubs || []).filter(Boolean);
    const recent = trackRecentSubsOn ? (dataCache.recentSubs || []).filter(Boolean) : [];
    const subs = fav.length ? fav.slice() : DEFAULT_SRBAR.slice();
    const seen = subs.map((x) => x.toLowerCase());
    recent.forEach((s) => { if (seen.indexOf(s.toLowerCase()) < 0) { subs.push(s); seen.push(s.toLowerCase()); } });
    const cur = ((bar.querySelector("a.choice.selected") || {}).textContent || "").toLowerCase();
    bar.innerHTML = srBarItems(subs.slice(0, 16).map((s) => ["/r/" + s + "/", s]), cur);
  }

  // "other discussions" — crossposts / duplicate submissions of the same link.
  function addOtherDiscussions(data) {
    const post = data && data[0] && data[0].data && data[0].data.children && data[0].data.children[0] && data[0].data.children[0].data;
    if (!post || post.is_self) return; // self posts have no duplicates
    const buttons = document.querySelector("#siteTable .thing.link .flat-list.buttons");
    if (!buttons || buttons.querySelector(".orr-other")) return;
    const li = document.createElement("li");
    li.innerHTML = '<a href="javascript:void(0)" class="orr-other">other discussions</a>';
    buttons.appendChild(li);
    li.querySelector("a").addEventListener("click", async (e) => {
      e.preventDefault();
      const link = li.querySelector("a");
      if (link.dataset.loading) return;
      link.dataset.loading = "1";
      link.textContent = "loading other discussions…";
      try {
        const id = (post.name || "").replace(/^t3_/, "");
        const res = await redditFetch(location.origin + "/duplicates/" + id + "/.json?raw_json=1");
        if (!res.ok) throw new Error("HTTP " + res.status);
        const j = await res.json();
        const dups = (j && j[1] && j[1].data && j[1].data.children) || [];
        const st = document.querySelector("#siteTable");
        const box = document.createElement("div");
        box.className = "orr-other-box";
        box.innerHTML =
          "<h4>Other discussions (" + dups.length + ")</h4>" +
          (dups.length
            ? "<ul>" + dups.map((c) => { const p = c.data; return '<li><a href="' + esc(p.permalink) + '">r/' + esc(p.subreddit) + "</a> — " + esc(p.num_comments || 0) + " comments · " + esc(p.score) + " points</li>"; }).join("") + "</ul>"
            : "<p>No other discussions found.</p>");
        if (st) st.appendChild(box);
        link.textContent = "other discussions (" + dups.length + ")";
        link.dataset.loading = "";
      } catch (err) {
        link.textContent = "other discussions — failed";
        link.dataset.loading = "";
      }
    });
  }

  // "mark unread" next to the post's comment-count/share buttons. Always shown
  // (markNewComments already recorded this visit by the time we get here, so
  // there's always something to forget) — clicking it again with nothing left
  // to reset is a harmless no-op via markThreadUnread's own guard.
  function addMarkUnreadButton() {
    const buttons = document.querySelector("#siteTable .thing.link .flat-list.buttons");
    if (!buttons || buttons.querySelector(".orr-mark-unread")) return;
    if (!document.querySelector("#siteTable .thing.link[data-fullname]")) return;
    const li = document.createElement("li");
    li.innerHTML = '<a href="javascript:void(0)" class="orr-mark-unread">mark unread</a>';
    buttons.appendChild(li);
    li.querySelector("a").addEventListener("click", (e) => {
      e.preventDefault();
      markThreadUnread();
    });
  }

  // Quick subreddit switcher (RES-style go-to), opened with `g`.
  function navigateTo(path) {
    const u = new URL(path, location.origin);
    scrollPositions[scrollKey()] = window.scrollY;
    historyNavKey = null;
    history.pushState(visitState(), "", u.pathname + u.search);
    window.scrollTo(0, 0);
    loadPage(u, false);
  }
  // Custom "top of last N hours/days": read the input from the time menu and navigate
  // to ?hours=N or ?days=N (jsonUrlFor maps it to a bucket; buildBody filters the window).
  function submitCustomWindow(fromEl, unit) {
    const area = fromEl.closest(".menuarea") || document;
    const input = area.querySelector(unit === "hours" ? ".orr-hours-input" : ".orr-days-input");
    const n = input ? parseInt(input.value, 10) : NaN;
    if (!(n > 0)) { if (input) input.focus(); return; }
    const r = ORR.isListingRoute(new URL(location.href));
    if (!r) return;
    navigateTo(r.basePath + "/?" + unit + "=" + Math.min(n, unit === "hours" ? 8760 : 3650));
  }

  function openQuickSwitch() {
    if (document.getElementById("orr-qs")) return;
    const ov = document.createElement("div");
    ov.id = "orr-qs";
    ov.setAttribute("role", "dialog");
    ov.setAttribute("aria-label", "go to subreddit");
    const list = (dataCache.favoriteSubs || []).concat(dataCache.recentSubs || []);
    const seen = {};
    const opts = list.filter((s) => s && !seen[s.toLowerCase()] && (seen[s.toLowerCase()] = 1)).slice(0, 15);
    ov.innerHTML =
      '<div class="orr-qs-box"><input id="orr-qs-input" placeholder="go to r/…  (Enter)" autocomplete="off" list="orr-qs-list" aria-label="subreddit name">' +
      '<datalist id="orr-qs-list">' + opts.map((s) => '<option value="' + esc(s) + '">').join("") + "</datalist>" +
      '<div class="orr-qs-hint">Enter to go &middot; Esc to close</div></div>';
    ov.addEventListener("click", (e) => { if (e.target === ov) closeQuickSwitch(); });
    document.body.appendChild(ov);
    const input = document.getElementById("orr-qs-input");
    input.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Enter") {
        const v = input.value.trim().replace(/^\/?(r\/)?/i, "").replace(/\/.*$/, "");
        closeQuickSwitch();
        if (v) navigateTo("/r/" + encodeURIComponent(v) + "/");
      } else if (e.key === "Escape") {
        closeQuickSwitch();
      }
    });
    input.focus();
  }
  function closeQuickSwitch() { const o = document.getElementById("orr-qs"); if (o) o.remove(); }

  // Per-subreddit overrides (force night, auto-expand). Sort/time is handled in
  // loadListing; this runs each render for the night/auto-expand parts.
  function applySubPrefs() {
    let r;
    try { const u = new URL(location.href); r = ORR.isListingRoute(u) || ORR.isCommentsRoute(u); } catch (e) { return; }
    const sp = r && r.sub ? subPrefOf(r.sub) : null;
    if (!sp) return;
    if (sp.night) document.documentElement.classList.add("orr-night"); // force-on (never removes)
    if (sp.autoExpand) {
      // Expand each post exactly once (mark it), so re-running on infinite-scroll
      // appends never re-opens a post the user manually collapsed.
      document.querySelectorAll("#siteTable .thing.link:not([data-orr-autoexp])").forEach((t) => {
        t.setAttribute("data-orr-autoexp", "1");
        const b = t.querySelector(".expando-button.collapsed");
        if (b) setExpando(b, true);
      });
    }
  }

  // RES's "show images": a link at the end of a listing's tabs opens every picture and
  // gallery post's preview, so you can just scroll; posts infinite scroll adds open too
  // while it's on (it shows selected); a second click closes every picture preview. Each page starts
  // with it as the "Show all images" option says. A post is opened once (marked), so
  // appends never re-open one the reader closed.
  let showImagesActive = false;
  // How the link was left on each page (scrollKey → on?), so Back finds the pictures as they were:
  // closed again, everything moved up and the place you'd got to was gone. (A fresh visit starts
  // as the option says; like infPages, for as long as this document lives.)
  const showImagesLeft = new Map();
  // (posts a filter hides are left out, unless the "N hidden — show" bar has them showing)
  const IMAGE_ROWS = "#siteTable .thing.link:not(.orr-hidden-post):is(:not(.orr-filtered), #siteTable.orr-reveal-filtered *)";
  function expandImagesPass() {
    ensureShowImagesLink();
    if (!showImagesActive) return;
    document.querySelectorAll(IMAGE_ROWS + ":not([data-orr-imgexp])").forEach((t) => {
      const b = t.querySelector(":scope > .entry .expando-button.collapsed.image"); // image + "image gallery"
      t.setAttribute("data-orr-imgexp", b ? "open" : "1"); // ("open": it opened this one)
      if (b) setExpando(b, true);
    });
  }
  function toggleShowImages() {
    showImagesActive = !showImagesActive;
    showImagesLeft.set(scrollKey(), showImagesActive);
    if (showImagesActive) {
      document.querySelectorAll("#siteTable .thing.link[data-orr-imgexp]").forEach((t) => t.removeAttribute("data-orr-imgexp"));
      expandImagesPass();
    } else {
      // every picture preview, and what it opened: a gallery that turned out a video when it
      // loaded (fillLazyExpando gives its button the type it found) is no longer .image
      document.querySelectorAll("#siteTable .thing.link .expando-button.expanded.image, " +
        "#siteTable .thing.link[data-orr-imgexp='open'] > .entry .expando-button.expanded").forEach((b) => setExpando(b, false));
    }
    updateShowImagesLink();
  }
  // The link goes on pages that list posts with pictures: a listing, search, a profile's posts.
  // Not a thread (its comments show their pictures anyway), nor a page with none to open (the
  // wiki, the inbox, a profile's comments, a text-only subreddit, or search logged out, whose
  // results don't say which are pictures), where it would do nothing; a page whose first
  // picture arrives later (infinite scroll) gets it then, and keeps it. A page that hasn't got it yet
  // is a new page: it starts as the option says, or on Back/Forward as you left it.
  function ensureShowImagesLink() {
    const menu = document.querySelector("#header .tabmenu");
    let li = document.getElementById("orr-show-images");
    const want = !!(menu && !document.querySelector(".commentarea") &&
      ((li && li.parentNode === menu) || document.querySelector("#siteTable .thing.link .expando-button.image")));
    if (!want) { if (li) li.remove(); showImagesActive = false; return; }
    if (li && li.parentNode === menu) return;
    if (li) li.remove();
    const key = scrollKey();
    showImagesActive = showImagesLeft.has(key) ? showImagesLeft.get(key) : expandImagesOn;
    li = document.createElement("li");
    li.id = "orr-show-images";
    li.innerHTML = '<a href="javascript:void(0)" class="choice orr-show-images" role="button">show images</a>';
    menu.appendChild(li);
    updateShowImagesLink();
  }
  // As RES has it: always "show images", shown selected (like the sort tab you're on) while it's on.
  function updateShowImagesLink() {
    const a = document.querySelector("#orr-show-images a");
    if (!a) return;
    a.parentNode.classList.toggle("selected", showImagesActive);
    a.title = showImagesActive ? "on: click to close every picture's preview" : "open every picture and gallery post's preview";
    a.setAttribute("aria-pressed", showImagesActive ? "true" : "false");
  }

  // Old reddit sizes the rank and vote columns for the whole page from its highest rank and
  // score (a <style> in each page's <head>: 1.1ex per rank digit; score digits, at least 3,
  // + 1.1ex), so every row's thumbnail and title start at the same x. Without it each row
  // was as wide as its own numbers and the thumbnail column wobbled. Pages added by
  // infinite scroll widen it when the numbers grow a digit.
  function sizeListingColumns() {
    const rows = document.querySelectorAll("#siteTable .thing.link");
    if (!rows.length) return;
    let rankDigits = 0, scoreDigits = 0;
    rows.forEach((t) => {
      const r = t.querySelector(":scope > .rank");
      const rt = r ? r.textContent.trim() : "";
      if (rt) rankDigits = Math.max(rankDigits, rt.length);
      const sc = parseInt(t.getAttribute("data-score") || "", 10); // (+1: an upvote can add a digit)
      if (!isNaN(sc)) scoreDigits = Math.max(scoreDigits, String(Math.abs(sc) + 1).length + (sc < 0 ? 1 : 0));
    });
    const css = (rankDigits ? `#siteTable .thing.link > .rank { width:${(rankDigits * 1.1).toFixed(1)}ex; }\n` : "") +
      `#siteTable .thing.link > .midcol { width:${(Math.max(3, scoreDigits) + 1.1).toFixed(1)}ex; }`;
    let st = document.getElementById("orr-colwidths");
    if (!st) {
      st = document.createElement("style");
      st.id = "orr-colwidths";
      (document.head || document.documentElement).appendChild(st);
    }
    if (st.textContent !== css) st.textContent = css;
  }

  function afterRender() {
    injectStaticCss();
    applyNightSchedule(); // re-evaluate the time-of-day schedule as you browse
    applyNight();
    applySubPrefs();
    ensureUiChrome();
    hideRivalBackToTop();
    setTimeout(hideRivalBackToTop, 1500); // catch rivals added late (RES etc.)
    patchSrBar();
    refreshSubTheme(); // the subreddit's own look (or none, outside one)
    if (pendingScrollRestore != null) {
      const y = pendingScrollRestore;
      pendingScrollRestore = null;
      setTimeout(() => window.scrollTo(0, y), 0);
    }
    kbIdx = -1;
    if (historyNavKey !== scrollKey()) showImagesLeft.delete(scrollKey()); // (not a Back/Forward here: "show images" starts afresh)
    markVisited(document); // before applyFilters so "hide read" can act
    markThreadNew(document); // "N new" badges + orr-has-new (so read posts with new comments aren't hidden)
    applyFilters(document);
    watchSeen(document);
    sizeListingColumns();
    patchTags(document);
    markNewComments();
    inlineImages(document);
    wireRedditVideos(document);
    enhanceVideoControls(document);
    addDownloadButtons(document);
    mountApps(document); // (a listing's app posts; until 2026-12-25 only once infinite scroll added more)
    enhanceComments(document);
    autoplayMedia(document);
    expandImagesPass();
    wireEmbedGates(document);
    if (document.querySelector(".commentarea")) rememberVisit();
    observeMores();
    fixBodyLinks(document);
    applyLoginState(document);
    fetchMe().then(() => { applyLoginState(document); moveOldRecords(); });
    schedulePinchBar(); // (a new body: redraw the pinch-zoom scrollbar if zoomed in)
  }
  function enhanceNewItems(scope) {
    mountApps(scope || document);
    fixBodyLinks(scope || document);
    applyLoginState(scope || document);
    markShownRead(scope || document); // (inbox pages only)
    markVisited(scope || document);
    markThreadNew(scope || document);
    applyFilters(scope || document);
    watchSeen(scope || document);
    sizeListingColumns();
    placeFlairs(scope || document); // (a subreddit's flair settings)
    patchTags(scope || document);
    inlineImages(scope || document);
    wireRedditVideos(scope || document);
    enhanceVideoControls(scope || document);
    addDownloadButtons(scope || document);
    autoplayMedia(scope || document);
    applySubPrefs(); // auto-expand newly-appended posts if this sub wants it
    expandImagesPass(); // "show images": expand newly-appended image posts
    wireEmbedGates(scope || document);
  }

  function hideGuard() {
    if (document.getElementById(GUARD_ID)) return;
    const s = document.createElement("style");
    s.id = GUARD_ID;
    // Hide the underlying page but keep our loading skeleton visible.
    s.textContent = "html{visibility:hidden!important}#orr-skeleton{visibility:visible!important}";
    (document.head || document.documentElement).appendChild(s);
  }
  function unhideGuard() {
    const s = document.getElementById(GUARD_ID);
    if (s) s.remove();
    hideSkeleton();
  }
  // A first load we couldn't rebuild: give the page back to Reddit, and say why in the
  // console ("sometimes I see new Reddit" can't be diagnosed otherwise). The next page
  // new Reddit moves to gets another try (see watchNativeNavigation).
  function fallBack(why, err) {
    fallbackStreak++;
    active = false;
    unhideGuard();
    const st = err && err.status != null ? " (" + (err.status ? "HTTP " + err.status : "network error / blocked request") + ")" : "";
    try { console.info("[Classic Layout for Reddit] showing Reddit's own page: " + why + st); } catch (e) { /* no console */ }
  }

  // A lightweight old-reddit-ish loading skeleton, shown on first paint.
  function showSkeleton() {
    if (document.getElementById("orr-skeleton") || !document.body) return;
    const sk = document.createElement("div");
    sk.id = "orr-skeleton";
    sk.setAttribute("aria-hidden", "true");
    let rows = "";
    for (let i = 0; i < 9; i++)
      rows += '<div class="orr-sk-row"><div class="orr-sk-thumb"></div><div class="orr-sk-lines"><div class="orr-sk-line w70"></div><div class="orr-sk-line w40"></div></div></div>';
    sk.innerHTML = '<div class="orr-sk-head"></div><div class="orr-sk-msg" role="status" aria-live="polite"></div><div class="orr-sk-body">' + rows + "</div>";
    document.body.appendChild(sk);
  }
  function setSkeletonMsg(text) {
    const m = document.querySelector("#orr-skeleton .orr-sk-msg");
    if (m) m.textContent = text || "";
  }
  function hideSkeleton() {
    const sk = document.getElementById("orr-skeleton");
    if (sk) sk.remove();
  }
  function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

  // Our stylesheet, and the subreddit's look (subLookReady): everything a page needs before it shows.
  async function ensureCss() {
    if (!document.getElementById(CSS_ID)) await loadOurCss();
    await subLookReady();
  }
  async function loadOurCss() {
    let text = "";
    try {
      const res = await fetch(CSS_URL);
      text = await res.text();
    } catch (e) {
      /* ignore — page still renders, just unstyled */
    }
    const style = document.createElement("style");
    style.id = CSS_ID;
    style.textContent = text;
    (document.head || document.documentElement).appendChild(style);
  }

  function jsonUrlFor(route, params) {
    const q = new URLSearchParams({ raw_json: "1", limit: "25" });
    if (params.after) {
      q.set("after", params.after);
      q.set("count", params.count || "25");
    } else if (params.before) {
      q.set("before", params.before);
      q.set("count", params.count || "25");
    }
    if (route.sort === "top" || route.sort === "controversial") {
      // custom "last N hours/days" → fetch the smallest covering bucket, then filter
      const bucket = windowBucket(params) || params.t;
      if (bucket) q.set("t", bucket);
    }
    return location.origin + route.basePath + "/.json?" + q.toString();
  }

  // ---------- logged-out fallback: Reddit's own server-rendered HTML -----------
  // Reddit answers every LOGGED-OUT .json request with a 403 "You've been blocked
  // by network security" HTML page (and old.reddit.com now redirects logged-out
  // visitors to a login wall), so for them the JSON path above never works. But
  // www.reddit.com still serves its own HTML — the listing partials new Reddit
  // pages through, and each thread page — and every post/comment in it carries its
  // data as attributes (<shreddit-post score=… comment-count=…>, <shreddit-comment
  // thingid=… parentid=…>). When the .json is refused we read those instead and
  // map them onto the exact JSON shapes the builders already take, so the rest of
  // the extension doesn't know the difference.

  let jsonBlocked = false; // a .json call was network-blocked on this page → go straight to HTML
  // No .json for now: logged out (Reddit blocks it), or the old site's requests for this minute
  // are spent (see oldSiteOut) — read new Reddit's HTML, as logged out, until they're back.
  function noJson() { return jsonBlocked || oldSiteOut(); }

  // Reddit's network-security block is a 403 *HTML* page; a genuine API 403
  // (private/quarantined sub) comes back as JSON and must still surface as-is.
  function isJsonBlock(res) {
    return !!res && res.status === 403 && !/json/i.test((res.headers && res.headers.get("content-type")) || "");
  }

  // Fetched HTML without its inline event handlers (onclick="…" and the like). Old reddit's
  // own pages — the r/a+b listing a subreddit's old sidebar comes from — carry dozens
  // (onclick="click_thing(this)", "change_state(this, 'hide', hide_thing)", …), and Chrome
  // checks every one against Reddit's Content-Security-Policy as it's parsed, even into an
  // inert DOMParser document, logging two errors for each ("Executing inline event handler
  // violates …": ~100 a page, 2026-11-19). They could never run; nothing here reads them.
  // Tags only (quoted values kept whole), attribute by attribute: page text can't be touched.
  const TAG_RE = /<[a-zA-Z](?:[^>"']|"[^"]*"|'[^']*')*>/g;
  const ATTR_RE = /(\s+)([^\s"'>\/=]+)(\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'>]+))?/g;
  const HANDLER_RE = /\son[a-z]+\s*=/i;
  function dropInlineHandlers(text) {
    if (!HANDLER_RE.test(text)) return text;
    return text.replace(TAG_RE, (tag) => (HANDLER_RE.test(tag) ? tag.replace(ATTR_RE, (m, sp, name) => (/^on[a-z]+$/i.test(name) ? "" : m)) : tag));
  }
  function parseInert(text) {
    return new DOMParser().parseFromString(dropInlineHandlers(String(text || "")), "text/html");
  }

  // Parse fetched HTML inertly (DOMParser runs no scripts and loads no images).
  // Reddit defers much of a page — including most comments — inside <template>s;
  // splice each template's content back in place so everything is in document
  // order with its real nesting.
  // Except a template for an error state (slot="error"): what Reddit shows only when its
  // own player fails. A video in a comment carries one next to the player ("Sorry,
  // something went wrong when loading this video.", a blurred copy of the poster and a
  // "View in app" link), and it came out under the working video as text and a picture.
  function parseHtmlDoc(text) {
    const doc = parseInert(text);
    for (let i = 0; i < 25; i++) {
      doc.querySelectorAll("template[slot='error']").forEach((t) => t.remove());
      const ts = doc.querySelectorAll("template");
      if (!ts.length) break;
      ts.forEach((t) => t.replaceWith(t.content));
    }
    return doc;
  }

  // Asking for Reddit's own partial rendering (what its faceplate-partial loader
  // requests) drops the page shell: ~40-60% smaller responses, same data.
  const HTML_ACCEPT = "text/vnd.reddit.partial+html, text/html;q=0.9";
  async function fetchHtmlDoc(path, init) {
    const res = await redditFetch(location.origin + path, Object.assign({ credentials: "include", headers: { Accept: HTML_ACCEPT } }, init || {}));
    if (!res.ok) {
      const err = new Error("HTTP " + res.status);
      err.status = res.status;
      err.retryAfter = retryAfterOf(res);
      throw err;
    }
    return parseHtmlDoc(await res.text());
  }

  // Rebuild Reddit-rendered rich text (post/comment bodies) from an allowlist of
  // markdown-ish tags and attributes, unwrapping everything else — so nothing from
  // the fetched page beyond plain formatting, links and images reaches our DOM.
  const MD_KEEP = { P: 1, BR: 1, HR: 1, A: 1, EM: 1, STRONG: 1, B: 1, I: 1, DEL: 1, S: 1, SUP: 1, SUB: 1, CODE: 1, PRE: 1, BLOCKQUOTE: 1, UL: 1, OL: 1, LI: 1, H1: 1, H2: 1, H3: 1, H4: 1, H5: 1, H6: 1, TABLE: 1, THEAD: 1, TBODY: 1, TR: 1, TH: 1, TD: 1, SPAN: 1, IMG: 1 };
  // (screen-reader-only text would show up as stray visible text once unwrapped)
  // (not <object>: a feed wraps a post's whole text in a link to the post, and wraps each
  // link inside it in an <object> to nest them — dropping those dropped every link, words
  // and all; unwrapped like any other tag, only what's inside it is kept)
  const MD_DROP = { SCRIPT: 1, STYLE: 1, TEMPLATE: 1, IFRAME: 1, EMBED: 1, SVG: 1, BUTTON: 1, INPUT: 1, FORM: 1, TEXTAREA: 1, SELECT: 1, NOSCRIPT: 1, LINK: 1, META: 1, "FACEPLATE-SCREEN-READER-CONTENT": 1 };
  const MD_VOID = { BR: 1, HR: 1, IMG: 1 };
  // opts.headingsAsStrong: render h1/h2 as bold text (sidebar widgets title every rule with an h2)
  // opts.wikiIds: keep a wiki's heading ids (wiki_…), what its own #wiki_… links go to
  function cleanMd(node, opts) {
    let out = "";
    if (!node) return out;
    node.childNodes.forEach((n) => {
      if (n.nodeType === 3) { out += esc(n.nodeValue); return; }
      if (n.nodeType !== 1) return;
      let tag = n.tagName.toUpperCase();
      if (MD_DROP[tag]) return;
      // new Reddit marks spoilers with a <spoiler-text> element; old reddit's CSS hides .md-spoiler-text
      if (tag === "SPOILER-TEXT") { out += `<span class="md-spoiler-text">${cleanMd(n, opts)}</span>`; return; }
      if (tag === "SHREDDIT-PLAYER" || tag === "SHREDDIT-PLAYER-2") { out += inlinePlayerHtml(n); return; }
      // A mod's announcement (AutoModerator's sticky): new Reddit folds it behind a
      // "Moderator Announcement  Read More »" bar (its link goes to "#") with the text
      // hidden under it. Old reddit just shows the text.
      if (tag === "SHREDDIT-MOD-COMMENT") {
        const text = n.querySelector("[id$='-post-rtjson-content']");
        out += cleanMd(text || n, opts);
        return;
      }
      if (tag === "FACEPLATE-TRACKER" && n.getAttribute("source") === "shreddit_read_mod_comment") return; // (that bar)
      // The search links Reddit adds to phrases in a text (see plainSearchTerms) come wrapped in
      // <search-telemetry-tracker> elements. Kept, with only the attributes that say what they
      // are (not their tracking data), so other add-ons and filters that look for them find them.
      if (tag === "SEARCH-TELEMETRY-TRACKER") {
        let ta = "";
        ["view-events", "click-events"].forEach((k) => {
          const v = n.getAttribute(k);
          if (v && /^[\w./-]{1,100}$/.test(v)) ta += ` ${k}="${esc(v)}"`;
        });
        out += `<search-telemetry-tracker${ta}>${cleanMd(n, opts)}</search-telemetry-tracker>`;
        return;
      }
      if (opts && opts.headingsAsStrong && (tag === "H1" || tag === "H2")) tag = "STRONG";
      if (!MD_KEEP[tag]) { out += cleanMd(n, opts); return; } // unknown wrapper → keep its contents
      let attrs = "";
      if (tag === "A") {
        const href = n.getAttribute("href") || "";
        if (/^(https?:\/\/|\/(?!\/)|#)/i.test(href) || MAILTO_RE.test(href)) attrs += ` href="${esc(href)}"`;
      } else if (tag === "IMG") {
        const src = n.getAttribute("src") || "";
        if (!/^https:\/\//i.test(src)) return;
        attrs += ` src="${esc(src)}" alt="${esc(n.getAttribute("alt") || "")}"`;
        ["width", "height"].forEach((k) => { const v = n.getAttribute(k); if (v && /^\d+$/.test(v)) attrs += ` ${k}="${v}"`; });
      } else if (tag === "SPAN") {
        if (/\bmd-spoiler-text\b/.test(n.getAttribute("class") || "")) attrs += ' class="md-spoiler-text"';
      } else if (tag === "TH" || tag === "TD") {
        const al = n.getAttribute("align");
        if (al && /^(left|right|center)$/i.test(al)) attrs += ` align="${al.toLowerCase()}"`;
      } else if (tag === "OL") {
        const st = n.getAttribute("start");
        if (st && /^\d+$/.test(st)) attrs += ` start="${st}"`;
      } else if (opts && opts.wikiIds && /^H[1-6]$/.test(tag)) {
        const id = n.getAttribute("id") || "";
        if (/^wiki_[\w.-]{1,200}$/.test(id)) attrs += ` id="${esc(id)}"`; // (only wiki_…: never one of the page's own)
      }
      const t = tag.toLowerCase();
      out += MD_VOID[tag] ? `<${t}${attrs}>` : `<${t}${attrs}>${cleanMd(n, opts)}</${t}>`;
    });
    return out;
  }

  // Reddit turns some phrases in comments and posts into links to a Reddit search for them
  // ("/search/?q=…"), links the author never wrote. Each sits in a <search-telemetry-tracker
  // view-events="post_detail/view/highlight">. With "Remove Reddit's added search links" on (the
  // default) the link becomes plain text; the wrapper stays. The address is kept on the text, so
  // switching the option off puts the links back.
  const SEARCH_TERM_SEL = 'search-telemetry-tracker[view-events="post_detail/view/highlight"]';
  function plainSearchTerms(scope) {
    const root = scope && scope.querySelectorAll ? scope : document;
    if (plainSearchTermsOn) {
      root.querySelectorAll(SEARCH_TERM_SEL + " a[href]").forEach((a) => {
        if (!a.closest(".md")) return;
        const s = document.createElement("span");
        s.className = "orr-search-term";
        s.setAttribute("data-orr-href", a.getAttribute("href"));
        s.textContent = a.textContent;
        a.replaceWith(s);
      });
    } else {
      root.querySelectorAll(SEARCH_TERM_SEL + " span.orr-search-term[data-orr-href]").forEach((s) => {
        const a = document.createElement("a");
        a.setAttribute("href", s.getAttribute("data-orr-href"));
        a.textContent = s.textContent;
        s.replaceWith(a);
      });
    }
  }
  // A post or comment text just went on the page: Reddit's added search links, then email addresses.
  function fixBodyLinks(scope) {
    plainSearchTerms(scope);
    linkifyEmails(scope);
  }

  // An email link: mailto: plus an address (no other scheme, no markup characters).
  const MAILTO_RE = /^mailto:[^\s"'<>()\\]+@[^\s"'<>()\\]+$/i;
  // Email addresses written as plain text in a post / comment / sidebar become mailto:
  // links, like on new Reddit. (Logged out, Reddit's own mailto links come through
  // cleanMd; logged in, the JSON's HTML can carry them as plain text.) Built as DOM
  // nodes, never markup; text already inside a link or code is left alone.
  const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*\.[A-Za-z]{2,24}(?![\w-])/g;
  function linkifyEmails(scope) {
    const root = scope && scope.querySelectorAll ? scope : document;
    const mds = Array.from(root.querySelectorAll(".md"));
    if (root.matches && root.matches(".md")) mds.push(root);
    mds.forEach((md) => {
      if (md.closest(".orr-editor")) return; // (the preview links its own)
      const walker = document.createTreeWalker(md, NodeFilter.SHOW_TEXT);
      const hits = [];
      while (walker.nextNode()) {
        const t = walker.currentNode;
        if (t.nodeValue.indexOf("@") >= 0 && !t.parentElement.closest("a, code, pre, textarea")) hits.push(t);
      }
      hits.forEach((t) => {
        const text = t.nodeValue;
        EMAIL_RE.lastIndex = 0;
        let m, last = 0, frag = null;
        while ((m = EMAIL_RE.exec(text))) {
          frag = frag || document.createDocumentFragment();
          frag.appendChild(document.createTextNode(text.slice(last, m.index)));
          const a = document.createElement("a");
          a.href = "mailto:" + m[0];
          a.textContent = m[0];
          frag.appendChild(a);
          last = m.index + m[0].length;
        }
        if (!frag) return;
        frag.appendChild(document.createTextNode(text.slice(last)));
        t.replaceWith(frag);
      });
    });
  }

  // A media player inside a comment/post body. GIFs (incl. giphy) are silent MP4s on
  // Reddit's CDN → a looping inline video. Videos stream from v.redd.it (HLS) →
  // the plain v.redd.it link the JSON API gives, which expandCommentMedia expands.
  function inlinePlayerHtml(player) {
    const gif = gifPlayerSrc(player);
    if (gif) return `<video class="orr-inline-gif" src="${esc(gif)}" autoplay loop muted playsinline preload="metadata"></video>`;
    const m = /^https:\/\/v\.redd\.it\/(?:link\/[^/]+\/asset\/)?([A-Za-z0-9]+)/.exec(player.getAttribute("src") || "");
    return m ? `<a href="https://v.redd.it/${m[1]}">https://v.redd.it/${m[1]}</a>` : "";
  }

  // "2026-10-14T19:20:16.991000+0000" → epoch seconds. Normalised to strict ISO
  // first: microseconds and a colon-less offset aren't parsed by every engine.
  function isoToUtc(s) {
    if (!s) return 0;
    const t = Date.parse(String(s).replace(/(\.\d{3})\d+/, "$1").replace(/([+-]\d\d)(\d\d)$/, "$1:$2"));
    return isNaN(t) ? 0 : t / 1000;
  }
  function absUrl(u) {
    try { return new URL(u, location.origin).href; } catch (e) { return ""; }
  }
  function intAttr(el, name) {
    const n = parseInt(el.getAttribute(name), 10);
    return isNaN(n) ? 0 : n;
  }
  // The smallest candidate in an <img>'s srcset (thumbnails don't need the 640px one).
  function smallestSrc(img) {
    if (!img) return "";
    let best = "", bw = Infinity;
    (img.getAttribute("srcset") || img.getAttribute("data-lazy-srcset") || "").split(",").forEach((part) => {
      const m = /^\s*(\S+)\s+(\d+)w\s*$/.exec(part);
      if (m && +m[2] < bw) { bw = +m[2]; best = m[1]; }
    });
    return best || img.getAttribute("src") || img.getAttribute("data-lazy-src") || "";
  }

  // A <shreddit-player>'s packaged-media-json lists progressive MP4s (video+audio)
  // on packaged-media.redd.it. Pick the largest that's at most 720p tall.
  function packagedMp4(player) {
    let perms = [];
    try {
      const pm = JSON.parse(player.getAttribute("packaged-media-json") || "null");
      perms = (pm && pm.playbackMp4s && pm.playbackMp4s.permutations) || [];
    } catch (e) {
      return null;
    }
    const opts = perms
      .map((p) => p && p.source)
      .filter((s) => s && /^https:\/\/packaged-media\.redd\.it\//.test(s.url || ""))
      .map((s) => ({ url: s.url, width: (s.dimensions && s.dimensions.width) || 0, height: (s.dimensions && s.dimensions.height) || 0 }))
      .sort((a, b) => a.height - b.height);
    if (!opts.length) return null;
    const fit = opts.filter((o) => o.height && o.height <= 720);
    const best = Object.assign({}, fit.length ? fit[fit.length - 1] : opts[0]);
    // (≤ 480 lines for the add-on's own player, which decodes in software: softvideo.mjs)
    const small = opts.filter((o) => o.height && o.height <= 480);
    if (small.length && small[small.length - 1].url !== best.url) best.small = small[small.length - 1].url;
    return best;
  }

  // A v.redd.it video (https://v.redd.it/<id>) as a post's media: picture and sound come from
  // its DASH manifest (dash.js, or the add-on's own player: postExpando, wireRedditVideo).
  function vRedditMedia(base) {
    return { reddit_video: { fallback_url: base + "/CMAF_480.mp4?source=fallback", has_audio: true } };
  }

  // One <shreddit-post> → the `data` object of a t3 in Reddit's JSON.
  function postFromShreddit(el) {
    const g = (n) => el.getAttribute(n) || "";
    const fullname = g("id");
    if (!/^t3_/.test(fullname)) return null;
    const type = g("post-type");
    const permalink = g("permalink");
    const href = g("content-href");
    const sub = g("subreddit-name") || g("subreddit-prefixed-name").replace(/^r\//, "");
    // A self post: "text", or "multi_media" (text with inline images), or any post
    // that's a self.<sub> domain / links to itself — new Reddit has more types than
    // old reddit's link-vs-self split. (A video post linking to itself is still a video: its
    // text would have hidden the video.)
    const isSelf = type === "text" || type === "multi_media" || type === "poll" || /^self\./i.test(g("domain")) ||
      (!!href && type !== "video" && absUrl(href).replace(/\/+$/, "") === absUrl(permalink).replace(/\/+$/, ""));
    const d = {
      name: fullname, id: fullname.slice(3), permalink,
      title: g("post-title"), author: g("author"), subreddit: sub,
      domain: g("domain") || (isSelf ? "self." + sub : ""),
      score: intAttr(el, "score"), num_comments: intAttr(el, "comment-count"),
      created_utc: isoToUtc(g("created-timestamp")),
      over_18: el.hasAttribute("nsfw"), spoiler: el.hasAttribute("spoiler"),
      stickied: el.hasAttribute("stickied"), locked: el.hasAttribute("locked"),
      subreddit_nsfw: el.hasAttribute("subreddit-nsfw"),
      is_self: isSelf,
      url: absUrl(href || permalink),
    };
    const ratio = parseFloat(g("upvote-ratio")); // (a fraction: "0.9164989939637826")
    if (ratio >= 0 && ratio <= 1) d.upvote_ratio = ratio;
    // A poll: <shreddit-post-poll> (seen 2026-12-16, in feeds and on thread pages). Open:
    // "Closes <faceplate-timeago ts> • <faceplate-number number> total votes", its choices as radio
    // inputs, no counts. Closed: "Poll closed <faceplate-number> votes", then each choice's text
    // over a bar and its own <faceplate-number>.
    const poll = el.querySelector("shreddit-post-poll");
    if (poll) {
      const nums = Array.from(poll.querySelectorAll("faceplate-number[number]"));
      const count = (n) => parseInt(n.getAttribute("number"), 10) || 0;
      const radios = poll.querySelectorAll("faceplate-radio-input[name='poll']");
      const options = radios.length
        ? Array.from(radios, (o) => ({ id: o.getAttribute("value") || "", text: o.textContent.replace(/\s+/g, " ").trim() }))
        : nums.slice(1).map((n) => {
          let opt = n.parentElement; // up to the choice's own box: the nearest one with its text
          while (opt && opt !== poll && !opt.textContent.trim()) opt = opt.parentElement;
          return opt && opt !== poll ? { id: "", text: opt.textContent.replace(/\s+/g, " ").trim(), vote_count: count(n) } : null;
        });
      const ends = poll.querySelector("faceplate-timeago[ts]");
      if (options.length && options.every((o) => o && o.text)) {
        d.poll_data = {
          options,
          total_vote_count: nums.length ? count(nums[0]) : null,
          voting_end_timestamp: ends ? isoToUtc(ends.getAttribute("ts")) * 1000 || null : null,
        };
        if (!radios.length) d.poll_data.orr_closed = true;
      }
    }
    if (el.hasAttribute("is-author-deleted") || !d.author) d.author = "[deleted]";
    if (type === "crosspost") {
      const xm = /\/comments\/([a-z0-9]+)/i.exec(href);
      if (xm) d.crosspost_parent = "t3_" + xm[1];
    }

    const flair = el.querySelector("shreddit-post-flair[slot='post-flair'], shreddit-post-flair");
    const flairText = flair ? flair.textContent.replace(/\s+/g, " ").trim() : "";
    if (flairText) {
      d.link_flair_text = flairText;
      const styled = flair.querySelector("[style*='background']");
      const st = styled ? styled.getAttribute("style") || "" : "";
      const bg = /background(?:-color)?\s*:\s*(#[0-9a-f]{3,8})/i.exec(st);
      if (bg) {
        d.link_flair_background_color = bg[1];
        d.link_flair_text_color = /(?:^|;)\s*color\s*:\s*(#fff(?:fff)?|white)\b/i.test(st) ? "light" : "dark";
      }
    }

    // Look for media only in the post's media slot: elsewhere the card carries
    // i.redd.it award/avatar icons that must not be mistaken for the post's image.
    const media = el.querySelector("[slot='post-media-container']") || el;
    // NSFW media comes twice: blur=40 previews (slot "blurred") and the real thing
    // (slot "revealed"). Drop the blurred copy — the extension does its own blurring.
    media.querySelectorAll("shreddit-blurred-container > [slot='blurred']").forEach((n) => n.remove());
    const player = media.querySelector("shreddit-player, shreddit-player-2");
    const gallery = media.querySelector("gallery-carousel");
    const primary = media.querySelector("img[data-post-media-primary]");
    if (player) {
      const vm = /https:\/\/v\.redd\.it\/[A-Za-z0-9]+/.exec(player.getAttribute("src") || (player.querySelector("source") || { getAttribute: () => "" }).getAttribute("src") || href);
      const posterEl = player.querySelector("img[slot='poster']");
      const poster = (posterEl && posterEl.getAttribute("src")) || player.getAttribute("poster") || "";
      const mp4 = packagedMp4(player);
      const gifMp4 = gifPlayerSrc(player);
      if (mp4) {
        // Reddit's own signed, progressive MP4 with the audio muxed in: a plain
        // <video> plays it with sound — no dash.js and no v.redd.it access needed
        // (v.redd.it itself 403s us; see redditVideoReachable).
        d.is_video = true;
        d.media = { reddit_video: { fallback_url: mp4.url, width: mp4.width, height: mp4.height, has_audio: false, orr_muxed: true, orr_soft_url: mp4.small || null } };
      } else if (gifMp4) {
        // post-type "gif": Reddit serves the GIF as a silent MP4 rendition
        d.is_video = true;
        d.media = { reddit_video: { fallback_url: gifMp4, is_gif: true, has_audio: false } };
      } else if (vm) {
        d.is_video = true;
        d.media = vRedditMedia(vm[0]);
      }
      if (poster) { d.preview = { images: [{ source: { url: poster } }] }; d.thumbnail = poster; }
    } else if (gallery) {
      const items = [];
      gallery.querySelectorAll("li[slot^='page-']").forEach((li) => {
        const sized = li.querySelector("img[width]");
        const full = li.querySelector("img[src^='https://i.redd.it/']");
        const src = (full && full.getAttribute("src")) || (sized && (sized.getAttribute("src") || sized.getAttribute("data-lazy-src"))) || "";
        const cap = li.querySelector("gallery-caption"); // (each picture's caption and link)
        if (src) items.push({ src, w: sized ? intAttr(sized, "width") : 0, h: sized ? intAttr(sized, "height") : 0, thumb: smallestSrc(sized),
          caption: (cap && cap.getAttribute("image-caption")) || "", outbound_url: (cap && cap.getAttribute("outbound-url")) || "" });
      });
      if (items.length) {
        d.is_gallery = true;
        d.gallery_data = { items: items.map((it, i) => ({ media_id: "m" + i, caption: it.caption, outbound_url: it.outbound_url })) };
        d.media_metadata = {};
        items.forEach((it, i) => { d.media_metadata["m" + i] = { s: { u: it.src, x: it.w || undefined, y: it.h || undefined } }; });
        d.thumbnail = items[0].thumb || items[0].src;
      }
    } else if (primary && (type === "image" || type === "crosspost")) {
      const full = media.querySelector("img[src^='https://i.redd.it/']:not([src*='/snoovatar/'])");
      const src = (full && full.getAttribute("src")) || primary.getAttribute("src") || "";
      if (src) {
        d.post_hint = "image";
        d.preview = { images: [{ source: { url: src } }] };
        if (type === "image" && /^https:\/\/i\.redd\.it\//.test(href)) d.url = href;
      }
      d.thumbnail = smallestSrc(primary);
    } else if (primary) {
      d.thumbnail = smallestSrc(primary); // a link post's preview card: thumbnail only, like old reddit
      d.orr_zoom = srcNear(primary, 640); // (…and a bigger one for hovering the thumbnail)
    } else {
      const th = el.querySelector("[slot='thumbnail'] img");
      if (th) { d.thumbnail = smallestSrc(th); d.orr_zoom = srcNear(th, 640); }
    }
    // A video post that came without its player: Reddit sometimes sends just the poster
    // picture (2026-12-15, r/mexico), and the post showed no video at all. Its link is still
    // v.redd.it/<id>: play it from the video's manifest, like a player without its MP4 list.
    const vr = !d.media && !d.is_gallery && !isSelf && /^https:\/\/v\.redd\.it\/[A-Za-z0-9]+(?=\/?(?:[?#]|$))/.exec(href);
    if (vr) {
      d.is_video = true;
      d.media = vRedditMedia(vr[0]);
      const pic = primary || media.querySelector("img[src^='https://external-preview.redd.it/'], img[src^='https://preview.redd.it/']");
      const poster = (pic && srcNear(pic, 640)) || d.orr_zoom || "";
      if (poster) d.preview = { images: [{ source: { url: poster } }] };
      if (!d.thumbnail && pic) d.thumbnail = smallestSrc(pic);
    }

    // An interactive Devvit app post (games, polls, maps, live threads…): Reddit's own app,
    // which the runtime can put back (see postExpandoContent / mountApps) when the page sent
    // its element: <devvit2-custom-post><devvit2-surface init="{…}"> — init is everything the
    // app needs (where it lives, a signed session token) — and the faceplate-loader that loads
    // Reddit's code for it.
    if (type === "customPost" || el.querySelector("devvit2-custom-post, devvit-blocks-renderer, shreddit-devvit-ui")) {
      d.orr_app = true;
      const surface = el.querySelector("devvit2-custom-post > devvit2-surface[init]");
      if (surface) {
        const loader = el.querySelector("faceplate-loader[name^='Devvit2CustomPostFeature']") ||
          (el.ownerDocument && el.ownerDocument.querySelector("faceplate-loader[name^='Devvit2CustomPostFeature']"));
        const vars = ((surface.getAttribute("style") || "").match(/--devvit2-[\w-]+\s*:\s*[^;]+/g) || []).map((v) => v.trim()).join("; ");
        d.orr_app_surface = {
          init: surface.getAttribute("init") || "",
          style: vars,
          loader: loader && loader.getAttribute("name") && loader.getAttribute("src")
            ? { name: loader.getAttribute("name"), src: loader.getAttribute("src"), prefix: loader.getAttribute("data-prefix") || "" } : null,
        };
      }
    }

    const ownBody = el.querySelector(`[id="${fullname}-post-rtjson-content"]`);
    const body = ownBody || el.querySelector("shreddit-post-text-body [property='schema:articleBody']");
    const cleaned = body ? cleanMd(body) : "";
    // Listing feeds sometimes send a text+image post's body empty (its figure left out):
    // treat that as no body, like old reddit's empty self post, rather than an empty expando.
    const hasBody = /<img\b/i.test(cleaned) || cleaned.replace(/<[^>]*>|&nbsp;|\s/g, "") !== "";
    const bodyHtml = hasBody ? '<div class="md">' + cleaned + "</div>" : "";
    if (hasBody && (d.is_self || ownBody)) d.selftext_html = bodyHtml; // (a link post can carry body text too)
    else if (hasBody && type === "crosspost") d.crosspost_parent_list = [{ is_self: true, selftext_html: bodyHtml }]; // the original's text
    // A post its subreddit's moderators removed: new Reddit sends a banner ("Sorry, this
    // post has been removed by the moderators of r/x.") and no text. Old reddit shows
    // "[removed]" as the text ("[deleted]" when the author deleted it), not a blank post.
    const removed = !hasBody && d.is_self && el.querySelector("[slot='post-removed-banner']");
    if (removed) d.selftext_html = `<div class="md"><p>${/\bdeleted\b/i.test(removed.textContent) ? "[deleted]" : "[removed]"}</p></div>`;
    // Feeds send an image / gallery / video post without its text, even when it has some
    // (only the post's own page carries it): the listing fetches it when the preview opens.
    if (!body && !d.is_self && type !== "crosspost" && (d.post_hint === "image" || d.is_gallery || d.is_video) &&
        el.getAttribute("view-context") !== "CommentsPage") d.orr_text_unsent = true;
    return d;
  }

  // A <shreddit-player> that plays a GIF (post or comment): its src is a silent MP4
  // rendition on Reddit's image CDN. "" if this player isn't one.
  function gifPlayerSrc(player) {
    const src = (player && player.getAttribute("src")) || "";
    // (cf.preview.redd.it: the same MP4 through another of Reddit's CDNs — Chromium got its
    //  comment GIFs from there on 2026-11-20, and they were dropped, leaving an empty link)
    return (player.hasAttribute("gif") || /[?&]format=mp4\b/.test(src)) && /^https:\/\/(?:cf\.)?(preview|external-preview|i)\.redd\.it\//.test(src) ? src : "";
  }

  // A subreddit page's "community highlight" cards (its stickies) → t3 data. A card
  // carries the title, permalink, vote/comment counts and sometimes a thumbnail or
  // flair — no author or post time (buildItem leaves those out of the tagline):
  // fillStickies fetches those. (Approach from PR #28 by @dirkaw.)
  function stickiesFromHtml(doc) {
    const out = [];
    doc.querySelectorAll("community-highlight-card").forEach((card) => {
      const m = /^highlight_card_(t3_[a-z0-9]+)$/i.exec(card.id || "");
      const a = card.closest("a[href]");
      const permalink = a ? a.getAttribute("href") || "" : "";
      const titleEl = card.querySelector("[slot='title']");
      const title = titleEl ? titleEl.textContent.replace(/\s+/g, " ").trim() : "";
      if (!m || !title || !/^\/r\/[^/]+\/comments\//.test(permalink) || out.some((d) => d.name === m[1])) return;
      const sub = (card.getAttribute("subreddit-prefixed-name") || "").replace(/^r\//i, "");
      const nums = Array.from(card.querySelectorAll("[slot='upvotes-and-comments'] faceplate-number")).map((n) => parseInt(n.getAttribute("number"), 10));
      const flair = card.querySelector("[slot='label'] [aria-label^='Flair:']");
      const thumb = card.getAttribute("src") || "";
      out.push({
        name: m[1], id: m[1].slice(3), title, permalink, url: absUrl(permalink),
        subreddit: sub, domain: "self." + sub, author: "", created_utc: 0,
        score: isNaN(nums[0]) ? 0 : nums[0], hide_score: isNaN(nums[0]), num_comments: isNaN(nums[1]) ? 0 : nums[1],
        is_self: true, stickied: true,
        link_flair_text: flair ? flair.textContent.replace(/\s+/g, " ").trim() : "",
        thumbnail: /^https:\/\//.test(thumb) ? thumb : "",
      });
    });
    return out;
  }
  // A highlight card has no author or post time, but the sticky's own thread page has them: ask
  // for it alongside the feed. Only the post is read (~60 KB), at its full address, so there's
  // no redirect first: one request, 2 of the ~275 units Reddit allows logged out per 10 minutes.
  // The answer is remembered for this browser session (a sticky stays up for days), so a
  // subreddit's stickies are asked about once. Not asked while Reddit's allowance is low, and
  // never waited on more than STICKY_WAIT: a slow answer only means the card as before.
  const STICKY_WAIT = 3000;
  const STICKY_KEEP = 300; // stickies remembered (the oldest answers are dropped)
  const stickyAsked = new Map(); // t3 -> Promise<{ a, c } | null>: this page's requests
  let stickyTimesP = null; // -> this browser session's answers, t3 -> { a: author, c: created_utc }
  function fillStickies(list) {
    if (!stickyTimesP) stickyTimesP = sessionArea.get(["stickyTimes"]).then((r) => r.stickyTimes || {});
    return stickyTimesP.then((known) => Promise.all(list.map((s) => {
      const put = (k) => (k ? Object.assign(s, { author: k.a, created_utc: k.c }) : s);
      if (known[s.name]) return put(known[s.name]);
      let p = stickyAsked.get(s.name);
      if (!p) {
        if (sideLow("site") || !/^\/r\/[A-Za-z0-9_]+\/comments\/[a-z0-9]+\/[^/?#]+\/$/i.test(s.permalink)) return s;
        p = fetchPostOnly(s.permalink).then((d) => {
          if (!d || d.name !== s.name || !d.created_utc) return null;
          const k = { a: d.author || "", c: d.created_utc };
          known[s.name] = k;
          const names = Object.keys(known);
          names.slice(0, Math.max(0, names.length - STICKY_KEEP)).forEach((n) => delete known[n]);
          sessionArea.set({ stickyTimes: known });
          return k;
        }).catch(() => null);
        stickyAsked.set(s.name, p);
        p.then((k) => { if (!k) stickyAsked.delete(s.name); }); // (asked again next time)
      }
      return Promise.race([p, sleep(STICKY_WAIT).then(() => null)]).then(put);
    })));
  }

  // A wiki page from Reddit's own page for it (logged out, its .json is refused). That page
  // carries the wiki the way old reddit rendered it, <div class="md wiki"> with its wiki_ heading
  // ids, and under it "Last revised by <a href=/user/…> <faceplate-timeago ts>" (seen
  // 2026-12-19, r/zlibrary/wiki/index/access). → the JSON's shape ({ data: { content_html,
  // revision_by, revision_date } }), or null: no wiki on the page (Reddit's page says why).
  function wikiFromHtml(doc) {
    const md = doc.querySelector("div.md.wiki");
    if (!md) return null;
    const d = { content_html: cleanMd(md, { wikiIds: true }) };
    const rev = Array.from(doc.querySelectorAll("span")).find((el) => /^\s*Last revised by\b/.test(el.textContent || ""));
    if (rev) {
      const a = rev.querySelector("a[href^='/user/']");
      const name = a ? (a.textContent || "").trim() : "";
      if (/^[\w-]{1,40}$/.test(name)) d.revision_by = { kind: "t2", data: { name } };
      const ts = rev.querySelector("faceplate-timeago[ts]");
      const t = ts ? isoToUtc(ts.getAttribute("ts")) : 0;
      if (t) d.revision_date = t;
    }
    return { kind: "wikipage", data: d };
  }

  // A subreddit's right-rail partial → { name, prefixedName, description,
  // weeklyVisitors, weeklyContributions, sections: [{ title, html }] }, or null.
  // Each widget is titled by an h2; its block is the largest ancestor of that
  // title holding no other widget title and not the header.
  // (Approach from PR #28 by @dirkaw.)
  function railFromHtml(doc) {
    const header = doc.querySelector("shreddit-subreddit-header");
    if (!header) return null;
    const num = (n) => { const v = parseInt(header.getAttribute(n), 10); return isNaN(v) ? null : v; };
    // widget titles sit straight in a <div>; rule titles are wrapped in <span>s
    // (usually inside <li>/<details>, but a rule without a description isn't)
    const titles = Array.from(doc.querySelectorAll("h2")).filter((h) =>
      !h.closest("li, details, shreddit-subreddit-header") && h.parentElement && h.parentElement.tagName === "DIV");
    // Find every widget's block before changing the DOM: removing a title early
    // would let later widgets climb past it and swallow their neighbours.
    const blocks = titles.map((h) => {
      let block = h;
      for (let p = block.parentElement; p && p !== doc.body; p = p.parentElement) {
        if (p.contains(header) || titles.some((t) => t !== h && p.contains(t))) break;
        block = p;
      }
      return block === h ? null : { h, block };
    });
    const sections = [];
    blocks.forEach((w) => {
      if (!w) return;
      const links = Array.from(w.block.querySelectorAll("a[href]")).map((x) => x.getAttribute("href"));
      if (links.length && links.every((x) => /^https:\/\/developers\.reddit\.com\/apps\//i.test(x))) return; // "Installed Apps" mod tooling
      const title = w.h.textContent.replace(/\s+/g, " ").trim();
      w.h.remove();
      const html = cleanMd(w.block, { headingsAsStrong: true }).trim();
      if (html.replace(/<[^>]*>/g, "").trim()) sections.push({ title, html });
    });
    return {
      name: header.getAttribute("name") || "",
      prefixedName: header.getAttribute("prefixed-name") || "",
      description: header.getAttribute("description") || "",
      weeklyVisitors: num("weekly-active-users"),
      weeklyContributions: num("weekly-contributions"),
      sections,
    };
  }

  // The HTML partial new Reddit pages listings through, or null where there's no
  // logged-out equivalent (multireddits, combined r/a+b) — those stay native.
  // Logged out, new Reddit's own front page (and r/all, which Reddit redirects
  // there) loads popular-feed. home-feed ignores sort and t, so every tab showed
  // the same multi-day "best" mix.
  function htmlListingPath(route, params, after) {
    const sort = route.sort || "hot";
    const bucket = sort === "top" || sort === "controversial" ? windowBucket(params) || params.t || "" : "";
    const sub = route.scope === "sub" ? String(route.sub || "") : "";
    const q = new URLSearchParams();
    let base;
    if (route.scope === "front" || /^(popular|all)$/i.test(sub)) {
      base = "/svc/shreddit/feeds/popular-feed?";
      q.set("sort", sort.toUpperCase());
      if (after) { q.set("after", btoa(after)); q.set("cursor", btoa(after)); }
    } else if (route.scope === "sub" && !route.combined && /^[A-Za-z0-9_]+$/.test(sub) && sub.toLowerCase() !== "all") {
      base = "/svc/shreddit/community-more-posts/" + encodeURIComponent(sort) + "/?";
      q.set("name", sub);
      if (after) q.set("after", btoa(after));
    } else {
      return null;
    }
    if (bucket) q.set("t", bucket.toUpperCase());
    return base + q.toString();
  }

  // Logged out, Reddit still serves a combined listing (r/a+b) as old reddit's own server-
  // rendered page — there's no new-Reddit feed for it. Read its <div class="thing link">s
  // and its "next" link, so it gets infinite scroll like every other listing (issue #31).
  function oldListingPath(route, params) {
    const sort = route.sort || "hot";
    const t = sort === "top" || sort === "controversial" ? windowBucket(params) || params.t || "" : "";
    const q = new URLSearchParams();
    if (t) q.set("t", t);
    if (params.after) { q.set("count", String(parseInt(params.count, 10) || 25)); q.set("after", params.after); }
    return route.basePath + "/" + (q.toString() ? "?" + q.toString() : "");
  }

  // One old-reddit <div class="thing link"> → the `data` of a t3 in Reddit's JSON. Its
  // data-* attributes carry nearly everything; an image's preview is in the expando's
  // cached HTML. Text posts' text and full galleries / videos aren't on the page (old
  // reddit fetched them when a preview opened), so those previews fill in when opened
  // (orr_lazy_expando), and an image post's own text is fetched then too (orr_text_unsent).
  function postFromOldThing(el) {
    const g = (n) => el.getAttribute("data-" + n) || "";
    const name = g("fullname");
    if (!/^t3_[a-z0-9]+$/i.test(name) || g("promoted") === "true") return null;
    const cls = " " + (el.getAttribute("class") || "").replace(/&#32;/g, " ") + " ";
    const permalink = g("permalink");
    if (!/^\/(r|user)\/[^/]+\/comments\/[a-z0-9]+\//i.test(permalink)) return null;
    const domain = g("domain");
    const isSelf = /^self\./i.test(domain);
    const title = el.querySelector(".entry a.title");
    const num = (n) => { const v = parseInt(g(n), 10); return isNaN(v) ? null : v; };
    const d = {
      name, id: name.slice(3), permalink,
      title: title ? title.textContent.replace(/\s+/g, " ").trim() : "",
      author: g("author") || "[deleted]", subreddit: g("subreddit"), domain,
      score: num("score") || 0, num_comments: num("comments-count") || 0,
      created_utc: (num("timestamp") || 0) / 1000,
      over_18: g("nsfw") === "true", spoiler: g("spoiler") === "true",
      stickied: / stickied /.test(cls), locked: / locked /.test(cls),
      is_self: isSelf,
      url: absUrl(isSelf ? permalink : g("url") || permalink),
    };
    // (a new post whose score the subreddit still hides: data-score is there, the column says •)
    const shown = el.querySelector(":scope > .midcol .score.unvoted");
    if (num("score") == null || (shown && shown.textContent.trim() === "\u2022")) d.hide_score = true;
    const flair = el.querySelector(".entry .top-matter .linkflairlabel");
    if (flair) d.link_flair_text = flair.textContent.trim() || flair.getAttribute("title") || "";
    const th = el.querySelector(":scope > a.thumbnail img[src]");
    const ts = th ? th.getAttribute("src").replace(/^\/\//, "https://") : "";
    if (/^https:\/\//.test(ts)) d.thumbnail = ts;
    const btn = el.querySelector(".entry .expando-button");
    const cached = el.querySelector(".expando[data-cachedhtml]");
    const media = cached ? parseHtmlDoc(cached.getAttribute("data-cachedhtml")) : null;
    const img = media && media.querySelector("img.preview[src]");
    if (g("is-gallery") === "true") { d.is_gallery = true; d.orr_lazy_expando = "image gallery"; }
    else if (/^https:\/\/v\.redd\.it\//.test(d.url) || (media && media.querySelector("[data-mpd-url], [data-hls-url]"))) { d.is_video = true; d.orr_lazy_expando = "video"; }
    else if (img && !externalMediaExpando(d.url)) {
      const src = isImageUrl(d.url) ? d.url : img.getAttribute("src").replace(/^\/\//, "https://");
      d.post_hint = "image";
      d.preview = { images: [{ source: { url: src, width: parseInt(img.getAttribute("width"), 10) || undefined, height: parseInt(img.getAttribute("height"), 10) || undefined } }] };
      d.orr_text_unsent = true;
    } else if (btn && /\bselftext\b/.test(btn.getAttribute("class") || "")) d.orr_lazy_expando = "selftext"; // (text post, or a link post with text)
    // (YouTube and other embeds come from d.url, as for every post)
    return d;
  }

  async function fetchOldListingHtml(route, params) {
    const path = oldListingPath(route, params);
    const key = "html:" + path;
    const hit = cache.get(key);
    if (hit && Date.now() - hit.t < CACHE_TTL) return hit.json;
    const doc = await fetchHtmlDoc(path);
    const posts = [];
    doc.querySelectorAll("#siteTable .thing.link[data-fullname]").forEach((el) => {
      const d = postFromOldThing(el);
      if (d && !posts.some((p) => p.name === d.name)) posts.push(d);
    });
    if (!posts.length && !params.after) {
      const err = new Error("empty combined listing"); // (a banned / private sub in it, say: Reddit's own page explains)
      err.status = 403;
      throw err;
    }
    const next = doc.querySelector(".nav-buttons .next-button a[href]");
    const m = next && /[?&]after=(t3_[a-z0-9]+)/i.exec(next.getAttribute("href") || "");
    const adult = !params.after && posts.length > 0 && posts.filter((p) => p.over_18).length * 2 >= posts.length;
    const json = { kind: "Listing", data: { children: posts.map((d) => ({ kind: "t3", data: d })), after: m ? m[1] : null, before: null }, orr_adult: adult };
    cache.set(key, { json, t: Date.now() });
    return json;
  }

  async function fetchListingHtml(route, params) {
    if (route.combined) return fetchOldListingHtml(route, params);
    // Logged out, r/all is Reddit's front feed (Reddit redirects it to "/"), which
    // has "best": offer that tab there too, and make it the default like on the
    // front page. Logged in, the .json API has no r/all "best", so this only
    // happens here. (Sets it on the route the caller renders with.)
    if (route.scope === "sub" && /^all$/i.test(route.sub || "")) {
      route.bestTab = true;
      if (route.basePath === route.homeBase && !params.after) {
        route.sort = "best";
        route.basePath = route.homeBase + "/best";
      }
    }
    const first = htmlListingPath(route, params, params.after);
    if (!first) {
      const err = new Error("no logged-out listing source");
      err.status = 403;
      throw err;
    }
    const key = "html:" + first;
    const hit = cache.get(key);
    if (hit && Date.now() - hit.t < CACHE_TTL) return hit.json;
    // Stickies aren't in the feed partial — only on the subreddit page itself, as
    // "community highlight" cards. Old reddit shows them atop the first hot page,
    // so fetch that page alongside (best-effort: no stickies if it fails).
    const stickiesP = route.scope === "sub" && (route.sort || "hot") === "hot" && !params.after && !/^all$/i.test(route.sub)
      ? fetchHtmlDoc("/r/" + encodeURIComponent(route.sub) + "/").then(stickiesFromHtml).then(fillStickies).catch(() => [])
      : Promise.resolve([]);
    const posts = [];
    let next = null, path = first;
    // The front page / r/popular feeds return only ~3 posts on their first call,
    // so keep paging (bounded) until there's a page's worth.
    for (let i = 0; i < 3 && path; i++) {
      const doc = await fetchHtmlDoc(path);
      doc.querySelectorAll("shreddit-post").forEach((el) => {
        if (el.parentElement && el.parentElement.closest("shreddit-post")) return; // a crosspost's embedded original
        const d = postFromShreddit(el);
        if (d && !posts.some((p) => p.name === d.name)) posts.push(d);
      });
      next = posts.length && doc.querySelector("faceplate-partial[src*='after=']") ? posts[posts.length - 1].name : null;
      if (posts.length >= 10 || !next) break;
      path = htmlListingPath(route, params, next);
    }
    // An empty feed is either a subreddit with nothing in this tab right now (r/Android's
    // top of the past 24 hours, a day after its last post) or one we can't see — banned,
    // private, or no such subreddit — whose feed is just as empty. Reddit's small
    // community hover card tells them apart (it's empty for the latter): show the empty
    // listing like old reddit, or leave the page to Reddit's own message.
    if (!posts.length && !params.after && !(route.scope === "sub" && !route.combined && (await hoverPartial("sub", route.sub)))) {
      const err = new Error("empty logged-out listing");
      err.status = 403;
      throw err;
    }
    const adult = route.scope === "sub" && !params.after && posts.length > 0 && // (an empty feed says nothing)
      (posts.some((p) => p.subreddit_nsfw) || posts.filter((p) => p.over_18).length * 2 >= posts.length);
    // A sticky that's also in the feed keeps its fuller feed data, moved to the top.
    const stickies = (await stickiesP).map((s) => {
      const i = posts.findIndex((p) => p.name === s.name);
      if (i < 0) return s;
      const p = posts.splice(i, 1)[0];
      p.stickied = true;
      return p;
    });
    const json = { kind: "Listing", data: { children: stickies.concat(posts).map((d) => ({ kind: "t3", data: d })), after: next, before: null }, orr_adult: adult };
    cache.set(key, { json, t: Date.now() });
    return json;
  }

  // Logged out, search.json is refused too: new Reddit's search results partial (posts
  // only) instead. A subreddit search with "limit my search to r/…" searches just that
  // subreddit; without it, all of Reddit, like old reddit.
  function htmlSearchPath(route, params) {
    const q = new URLSearchParams();
    q.set("q", params.q || "");
    q.set("type", "posts");
    if (params.sort && params.sort !== "relevance") q.set("sort", params.sort);
    if (params.t && params.t !== "all") q.set("t", params.t);
    const sub = route.sub && params.restrict_sr && /^[A-Za-z0-9_]+$/.test(route.sub) ? route.sub : "";
    return "/svc/shreddit" + (sub ? "/r/" + sub : "") + "/search/?" + q.toString();
  }

  // One page of new Reddit's search results (~7 posts) → t3 data, plus the partial that
  // continues it. There's no <shreddit-post> here: each result's title link sits in a
  // <search-telemetry-tracker> whose tracking JSON names the post, its author and its
  // subreddit; the card around it has the time, the vote and comment counts and a
  // thumbnail. (Nothing says what kind of post it is or where a link post points, so
  // every title opens the thread.)
  function searchPostsFromHtml(doc) {
    const posts = [];
    doc.querySelectorAll("a[data-testid='post-title']").forEach((a) => {
      const tr = a.closest("search-telemetry-tracker[data-faceplate-tracking-context]");
      let ctx = null;
      try { ctx = tr && JSON.parse(tr.getAttribute("data-faceplate-tracking-context")); } catch (e) { /* not a post */ }
      const post = (ctx && ctx.post) || {};
      if (!/^t3_[a-z0-9]+$/i.test(post.id || "") || posts.some((p) => p.name === post.id)) return;
      const card = a.closest("[data-testid='search-sdui-post'], [data-testid='search-post-with-content-preview']") || tr.parentElement || tr;
      const sr = ctx.subreddit || {};
      const href = a.getAttribute("href") || "";
      const id = post.id.slice(3);
      const d = {
        name: post.id, id,
        permalink: /^\/(r|user)\/[^/]+\/comments\/[a-z0-9]+\//i.test(href) ? href : "/comments/" + id + "/",
        title: post.title || a.getAttribute("aria-label") || a.textContent.replace(/\s+/g, " ").trim(),
        author: (ctx.profile && ctx.profile.name) || "[deleted]",
        subreddit: sr.name || (/^\/r\/([^/]+)\//.exec(href) || [])[1] || "",
        domain: "", score: 0, num_comments: 0,
        over_18: !!post.nsfw, spoiler: !!post.spoiler, subreddit_nsfw: !!sr.nsfw,
      };
      d.url = absUrl(d.permalink);
      const ts = card.querySelector("faceplate-timeago[ts]");
      d.created_utc = ts ? isoToUtc(ts.getAttribute("ts")) : 0;
      // "1.2K votes · 345 comments"
      card.querySelectorAll("[data-testid='search-counter-row'] faceplate-number").forEach((n) => {
        const v = parseInt(n.getAttribute("number"), 10);
        const num = isNaN(v) ? parseCount(n.textContent) || 0 : v;
        const what = (n.parentElement || n).textContent;
        if (/comment/i.test(what)) d.num_comments = num;
        else if (/vote/i.test(what)) d.score = num;
      });
      const th = card.querySelector("[data-testid='search_post_thumbnail']");
      const thumb = th ? smallestSrc(th) : "";
      // Old reddit draws no thumbnail where a post has none. (Which icon it would
      // get, text or link, can't be told: the results don't say what kind of post it is.)
      if (/^https:\/\//.test(thumb)) d.thumbnail = thumb;
      else if (!d.over_18) d.orr_no_thumb = true;
      posts.push(d);
    });
    const more = doc.querySelector("faceplate-partial[src*='cursor=']");
    const next = more && more.getAttribute("src");
    return { posts, next: isPartialPath(next) && /\/search\/\?/.test(next) ? next : null };
  }

  // A page of search results in the .json shape: `after` is the partial for the next page.
  async function fetchSearchHtml(route, params) {
    const first = params.after && isPartialPath(params.after) ? params.after : htmlSearchPath(route, params);
    const key = "html:" + first;
    const hit = cache.get(key);
    if (hit && Date.now() - hit.t < CACHE_TTL) return hit.json;
    const posts = [];
    let next = null, path = first;
    // ~7 results a call: keep paging (bounded) until there's a page's worth
    for (let i = 0; i < 3 && path; i++) {
      const r = searchPostsFromHtml(await fetchHtmlDoc(path));
      r.posts.forEach((d) => { if (!posts.some((p) => p.name === d.name)) posts.push(d); });
      next = r.posts.length ? r.next : null;
      if (posts.length >= 10) break;
      path = next;
    }
    const json = { kind: "Listing", data: { children: posts.map((d) => ({ kind: "t3", data: d })), after: next, before: null } };
    cache.set(key, { json, t: Date.now() });
    return json;
  }

  async function fetchSearch(route, params) {
    if (!noJson()) {
      const url = searchJsonUrl(route, params);
      const hit = cache.get(url);
      if (hit && Date.now() - hit.t < CACHE_TTL) return hit.json;
      const res = await redditFetch(url);
      if (!isJsonBlock(res)) {
        if (res.status === 429) return fetchSearchHtml(route, params); // (the old site's minute is spent)
        if (!res.ok) {
          const err = new Error("HTTP " + res.status);
          err.status = res.status;
          err.retryAfter = retryAfterOf(res);
          throw err;
        }
        const json = await res.json();
        cache.set(url, { json, t: Date.now() });
        return json;
      }
      jsonBlocked = true;
    }
    return fetchSearchHtml(route, params);
  }

  // Only ever fetch/POST same-origin Reddit partials taken from parsed HTML.
  function isPartialPath(p) {
    return typeof p === "string" && p.indexOf("/svc/shreddit/") === 0 && p.indexOf("..") < 0;
  }

  // "N more replies" / ?comments-remaining=N on a more-comments partial. The number comes as
  // <faceplate-number number="N">, empty until Reddit's own code fills it in (which it never
  // does in a page we fetch).
  function moreCountOf(p) {
    const n = p.querySelector("[noun='more_replies'] faceplate-number[number], button faceplate-number[number]");
    if (n) return parseInt(n.getAttribute("number"), 10) || 0;
    const m = /(\d[\d,]*)\s+more/i.exec(p.textContent || "") || /comments-remaining=(\d+)/.exec(p.getAttribute("src") || "");
    return m ? parseInt(m[1].replace(/,/g, ""), 10) || 0 : 0;
  }

  // <shreddit-comment>s (+ their "more" partials) under `root` → a t1/more tree in
  // Reddit's JSON shape. Comments whose parent isn't in this batch are the roots
  // (top-level comments on a thread page; the stub's own siblings in a partial).
  function commentsFromHtml(root, linkId) {
    const nodes = new Map();
    const roots = [];
    const attach = (parentId, node) => {
      const parent = parentId && nodes.get(parentId);
      (parent ? parent.data.replies.data.children : roots).push(node);
    };
    root.querySelectorAll("shreddit-comment").forEach((el) => {
      const id = el.getAttribute("thingid");
      if (!id || nodes.has(id)) return;
      const anc = el.parentElement && el.parentElement.closest("shreddit-comment");
      const parentId = el.getAttribute("parentid") || (anc && anc.getAttribute("thingid")) || linkId;
      // (this comment's own parts, not its replies')
      const own = (sel) => Array.prototype.find.call(el.querySelectorAll(sel), (n) => n.closest("shreddit-comment") === el) || null;
      const body = own("[slot='comment']");
      // Pinned by the subreddit's moderators: <shreddit-comment-badges stickied> (seen 2026-12-16).
      // A moderator's (or admin's) comment: distinguished-as="MODERATOR" there, and sometimes
      // is-mod-distinguished on the comment as well.
      const badges = own("shreddit-comment-badges");
      const stickied = !!badges && badges.hasAttribute("stickied");
      const dAs = String((badges && badges.getAttribute("distinguished-as")) || "").toLowerCase();
      const distinguished = dAs === "admin" || dAs === "moderator" ? dAs : el.hasAttribute("is-mod-distinguished") ? "moderator" : null;
      // A subreddit that hides new comments' scores sends them as "1": is-score-hidden says so.
      const row = own("shreddit-comment-action-row");
      // Edited: "• Edited <faceplate-timeago ts>" in the comment's own line, beside its time
      // (which sits in faceplate-tracker[noun=comment_time]); the cake on its author's cake day.
      const meta = own("[slot='commentMeta']");
      let edited = 0, cake = false;
      if (meta) {
        meta.querySelectorAll("faceplate-timeago[ts]").forEach((t) => {
          if (!edited && !t.closest("faceplate-tracker[noun='comment_time']") && /\bedited\b/i.test((t.parentElement || t).textContent)) edited = isoToUtc(t.getAttribute("ts"));
        });
        cake = !!meta.querySelector("img[src*='cake-day']");
      }
      const deleted = el.hasAttribute("is-comment-deleted") || el.getAttribute("author") === "[deleted]";
      const html = body ? cleanMd(body) : "";
      const node = {
        kind: "t1",
        data: {
          name: id, id: id.slice(3), parent_id: parentId, link_id: linkId,
          author: el.getAttribute("author") || "[deleted]",
          score: intAttr(el, "score"), score_hidden: !el.hasAttribute("score") || (!!row && row.hasAttribute("is-score-hidden")),
          created_utc: isoToUtc(el.getAttribute("created")),
          permalink: el.getAttribute("permalink") || "",
          body_html: html ? `<div class="md">${html}</div>` : deleted ? '<div class="md"><p>[deleted]</p></div>' : "",
          subreddit: (/^\/r\/([A-Za-z0-9_]+)\//.exec(el.getAttribute("permalink") || "") || [])[1] || "",
          stickied, distinguished,
          edited: edited || false, author_cakeday: cake || undefined,
          collapsed: el.hasAttribute("collapsed"),
          replies: { data: { children: [] } },
        },
      };
      nodes.set(id, node);
      attach(parentId, node);
    });
    root.querySelectorAll("faceplate-partial[src*='/more-comments/']").forEach((p) => {
      if (!isPartialPath(p.getAttribute("src"))) return;
      const anc = p.closest("shreddit-comment");
      const cursor = p.querySelector("input[name='cursor']");
      attach(anc ? anc.getAttribute("thingid") : null, {
        kind: "more",
        data: { count: moreCountOf(p), children: [], partial: p.getAttribute("src") || "", cursor: cursor ? cursor.value || "" : "" },
      });
    });
    return roots;
  }

  // A thread page → the [postListing, commentListing] pair the .json would return.
  // A thread link without its title slug (/r/x/comments/<id>/, /comments/<id>/) gets a
  // stub page that only redirects to the full URL; the full path it names, if it's
  // the same post on this site — else null.
  function canonicalThreadPath(doc, pathname) {
    const id = (/\/comments\/([a-z0-9]+)/i.exec(pathname) || [])[1];
    const upd = doc.getElementById("canonical-url-updater");
    let u = upd && upd.getAttribute("value");
    if (!u) {
      const call = doc.querySelector("#shreddit-redirect ac-call[method]");
      const m = call && /location\.replace\("([^"]+)"\)/.exec(call.getAttribute("method") || "");
      u = m && m[1];
    }
    if (!u || !id) return null;
    let p;
    try { p = new URL(u, "https://www.reddit.com"); } catch (e) { return null; }
    if (!/(^|\.)reddit\.com$/i.test(p.hostname)) return null;
    return new RegExp("^/r/[A-Za-z0-9_]+/comments/" + id + "/[^/?#]+/").test(p.pathname) && p.pathname !== pathname ? p.pathname : null;
  }
  async function fetchCommentsHtml(pathname, sort, commentId) {
    const s = sort === "best" ? "confidence" : sort; // new Reddit's name for "best" (from PR #28)
    const q = s ? "?sort=" + encodeURIComponent(s) : "";
    let doc = await fetchHtmlDoc(pathname + q);
    let postEl = doc.querySelector("shreddit-post");
    if (!postEl) {
      const full = canonicalThreadPath(doc, pathname); // a short link: follow its redirect once
      if (full) { doc = await fetchHtmlDoc(full + q); postEl = doc.querySelector("shreddit-post"); }
    }
    const post = postEl && postFromShreddit(postEl);
    if (!post) {
      const err = new Error("no post in thread HTML");
      err.status = 403;
      throw err;
    }
    // No sort asked for: the comments come in the thread's own order, which the moderators may
    // have picked (an AMA's "Q&A"): <shreddit-comment-tree-stats sort="QA">. CONFIDENCE is
    // Reddit's usual "best", not a pick.
    const stats = !s && doc.querySelector("shreddit-comment-tree-stats[sort]");
    const treeSort = stats ? stats.getAttribute("sort").toLowerCase() : "";
    if (treeSort && treeSort !== "confidence") post.suggested_sort = treeSort;
    let tree = commentsFromHtml(doc, post.name);
    if (commentId) {
      // A single comment's permalink: the page carries the whole thread, but old
      // reddit shows just the top-level thread holding that comment.
      const id = "t1_" + commentId;
      const holds = (n) => n.kind === "t1" && (n.data.name === id || n.data.replies.data.children.some(holds));
      const root = tree.find(holds);
      if (root) tree = [root];
    }
    return [
      { kind: "Listing", data: { children: [{ kind: "t3", data: post }] } },
      { kind: "Listing", data: { children: tree } },
    ];
  }

  // Just the post from a thread page, for a hover peek (and the "read" page's checks). The post
  // comes first (~60 KB of a page that runs to ~1 MB with its comments), so read until it's
  // complete and stop. A short link (/comments/<id>/) gets a page that only redirects: follow
  // it once.
  async function fetchPostOnly(pathname, followed, signal) { // (signal: aborts it, e.g. the "read" page's stop)
    const res = await redditFetch(location.origin + pathname, { credentials: "include", headers: { Accept: HTML_ACCEPT }, signal });
    if (!res.ok) {
      const err = new Error("HTTP " + res.status);
      err.status = res.status;
      err.retryAfter = retryAfterOf(res);
      throw err;
    }
    let text = "";
    const reader = res.body && res.body.getReader ? res.body.getReader() : null;
    if (!reader) text = await res.text();
    else {
      const dec = new TextDecoder();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const from = Math.max(0, text.length - 20);
        text += dec.decode(value, { stream: true });
        if (text.indexOf("</shreddit-post>", from) >= 0 || text.length > 2e6) {
          reader.cancel().catch(() => {}); // the comments aren't needed
          break;
        }
      }
    }
    const doc = parseHtmlDoc(text);
    const el = doc.querySelector("shreddit-post");
    if (!el && !followed) {
      const full = canonicalThreadPath(doc, pathname);
      if (full) return fetchPostOnly(full, true, signal);
    }
    const d = el && postFromShreddit(el);
    // a ~640px rendition for the peek, not the full-size original the expando uses
    const img = d && el.querySelector("[slot='post-media-container'] img[data-post-media-primary], gallery-carousel li[slot^='page-'] img[srcset]");
    if (img) d.orr_peek_img = srcNear(img, 640);
    return d;
  }
  // The srcset candidate closest to `want` px wide (at least it, if there is one).
  function srcNear(img, want) {
    let best = "", bw = 0;
    (img.getAttribute("srcset") || "").split(",").forEach((part) => {
      const m = /^\s*(\S+)\s+(\d+)w\s*$/.exec(part);
      if (!m) return;
      const w = +m[2];
      if (!best || (bw < want ? w > bw : w >= want && w < bw)) { best = m[1]; bw = w; }
    });
    const src = best || img.getAttribute("src") || "";
    return /^https:\/\//.test(src) ? src : "";
  }

  // ---- logged-out user profiles: Reddit's profile feed partials ----
  // overview / submitted / comments each have a feed (25 per page, after=base64
  // fullname, like listings). Sorting is a query param — the path segment is ignored.
  // The private sections (saved, upvoted…) need a login, so they stay native.
  const PROFILE_FEEDS = { overview: "profile_overview-more-posts", submitted: "profile_posts-more-posts", comments: "profile_comments-more-posts" };
  function htmlUserPath(ur, sort, t, after) {
    const feed = PROFILE_FEEDS[ur.section];
    if (!feed || !/^[A-Za-z0-9_-]+$/.test(ur.name || "")) return null;
    const s = sort || "new";
    const q = new URLSearchParams({ name: ur.name, sort: s });
    if (t && (s === "top" || s === "controversial")) q.set("t", t);
    if (after) q.set("after", btoa(after));
    return `/svc/shreddit/profiles/${feed}/${encodeURIComponent(s)}/?` + q.toString();
  }

  // One <shreddit-profile-comment> → the t1 `data` a user page's .json would carry.
  function profileCommentFromShreddit(el) {
    const id = el.getAttribute("comment-id") || "";
    if (!/^t1_/.test(id)) return null;
    const title = el.querySelector("h2 a[href]");
    const subA = Array.from(el.querySelectorAll("a[href^='/r/']")).find((a) => /^\/r\/[^/]+\/?$/.test(a.getAttribute("href")));
    const userA = el.querySelector("a[href^='/user/']");
    const um = userA && /^\/user\/([^/?#]+)/.exec(userA.getAttribute("href"));
    const row = el.querySelector("shreddit-comment-action-row[score]");
    const score = row ? parseInt(row.getAttribute("score"), 10) : NaN;
    const ts = el.querySelector("faceplate-timeago[ts]");
    const body = el.querySelector("[id$='-post-rtjson-content']");
    const post = el.querySelector("[post-id^='t3_']");
    const html = body ? cleanMd(body) : "";
    return {
      name: id, id: id.slice(3), author: um ? um[1] : "[deleted]",
      score: isNaN(score) ? 0 : score, score_hidden: isNaN(score),
      created_utc: ts ? isoToUtc(ts.getAttribute("ts")) : 0,
      permalink: el.getAttribute("href") || "",
      link_title: title ? title.textContent.replace(/\s+/g, " ").trim() : "",
      link_permalink: title ? title.getAttribute("href") || "" : "",
      link_id: post ? post.getAttribute("post-id") : "",
      subreddit: subA ? subA.getAttribute("href").split("/")[2] : "",
      body_html: html ? `<div class="md">${html}</div>` : "",
    };
  }

  // Logged out, Reddit's page for a profile marked mature (NSFW) opens with a blocking "Mature
  // Content … To view it, please log in to confirm your age" dialog (its tracking names the
  // experience nsfw_blocking_desktop), and the profile's feed comes back empty. (One look at that
  // page, only for a profile whose feed came back empty.)
  function ageGatedFromHtml(doc) {
    return !!(doc && doc.querySelector('[data-faceplate-tracking-context*="nsfw_blocking"]'));
  }
  async function profileAgeGated(name) {
    try {
      return ageGatedFromHtml(await fetchHtmlDoc("/user/" + encodeURIComponent(name) + "/"));
    } catch (e) {
      return false;
    }
  }

  async function fetchUserHtml(ur, sort, t, after) {
    const path = htmlUserPath(ur, sort, t, after);
    if (!path) {
      const err = new Error("no logged-out source for this profile section");
      err.status = 403;
      throw err;
    }
    const key = "html:" + path;
    const hit = cache.get(key);
    if (hit && Date.now() - hit.t < CACHE_TTL) return hit.json;
    const doc = await fetchHtmlDoc(path);
    const children = [];
    doc.querySelectorAll("shreddit-post, shreddit-profile-comment").forEach((el) => {
      if (el.tagName.toLowerCase() === "shreddit-post") {
        if (el.parentElement && el.parentElement.closest("shreddit-post")) return; // a crosspost's embedded original
        const d = postFromShreddit(el);
        if (d) children.push({ kind: "t3", data: d });
      } else {
        const d = profileCommentFromShreddit(el);
        if (d) children.push({ kind: "t1", data: d });
      }
    });
    let emptyText = "", ageLogin = false;
    if (!children.length && !after) {
      // Nothing to show: either the account keeps its posts hidden / hasn't posted, or
      // it doesn't exist. The (cheap) hover card tells them apart — a real account
      // still gets the old-layout profile with its stats; a missing one gets Reddit's
      // own "nobody on Reddit goes by that name" page.
      if (!(await hoverPartial("user", ur.name))) {
        const err = new Error("no such user");
        err.status = 404;
        throw err;
      }
      emptyText = `there doesn't seem to be anything here — u/${ur.name} may keep their posts hidden`;
      // …or it's marked mature: logged out, its feed is empty and Reddit's page for it asks you to
      // log in to confirm your age. (Only asked when this page is known to be logged out: Reddit
      // refused its .json, rather than just rate-limiting it.)
      if (jsonBlocked) ageLogin = await profileAgeGated(ur.name);
    }
    const last = children.length ? children[children.length - 1].data.name : null;
    const next = last && doc.querySelector("faceplate-partial[src*='more-posts'][src*='after=']") ? last : null;
    const posts = children.filter((c) => c.kind === "t3");
    const adult = !after && posts.length > 0 && posts.filter((c) => c.data.over_18).length * 2 >= posts.length;
    const json = { kind: "Listing", data: { children, after: next, before: null }, orr_adult: adult, orr_emptyText: emptyText, orr_ageLogin: ageLogin };
    cache.set(key, { json, t: Date.now() });
    return json;
  }

  // Logged out, adult (NSFW) communities and posts sit behind a one-click "over 18?"
  // gate, like old reddit's interstitial (logged in, Reddit applies the account's
  // own setting). The answer is remembered for this browser session (see sessionArea).
  let over18Ok = null;
  async function over18Confirmed() {
    if (over18Ok === null) {
      const r = await sessionArea.get(["over18"]); // (logged out only: this browser session's answer)
      over18Ok = !!(r && r.over18);
    }
    return over18Ok;
  }
  function confirmOver18() {
    over18Ok = true;
    sessionArea.set({ over18: true }); // (asked again in the next browser session)
  }
  // Show the gate in place of the page; `proceed` renders the already-fetched page.
  function showAgeGate(sub, isPost, proceed, what) {
    active = true; // before replaceBody(): see loadListing's comment on why
    replaceBody(buildAgeGate({ sub, post: isPost, what, me: meCached }), "over 18? — old reddit");
    patchHeader();
    const yes = document.querySelector(".orr-over18-yes");
    if (yes) yes.addEventListener("click", () => {
      confirmOver18();
      window.scrollTo(0, 0);
      proceed();
    });
  }

  async function fetchListing(route, params) {
    if (noJson()) return fetchListingHtml(route, params);
    const url = jsonUrlFor(route, params);
    const hit = cache.get(url);
    if (hit && Date.now() - hit.t < CACHE_TTL) return hit.json;
    const res = await redditFetch(url).catch(() => null);
    if (isJsonBlock(res)) {
      jsonBlocked = true;
      return fetchListingHtml(route, params);
    }
    if (!res || !res.ok) {
      const err = new Error("HTTP " + (res ? res.status : 0));
      err.status = res ? res.status : 0;
      err.retryAfter = res ? retryAfterOf(res) : 0;
      // Refused for now (429: the old site's minute is spent) or a hiccup: new Reddit's
      // HTML of the same page usually still answers. (Not every page has one — a user's
      // multireddit doesn't — and then the caller retries as before.)
      if (isTransient(err.status)) { try { return await fetchListingHtml(route, params); } catch (e) { /* none: retry */ } }
      throw err;
    }
    const json = await res.json();
    cache.set(url, { json, t: Date.now() });
    return json;
  }

  // New Reddit's own CSS must not style the rebuilt page. Its stylesheets stay in
  // <head> after the body swap, and its still-running scripts keep adding more
  // (e.g. the logged-out Google sign-in prompt's) — together they restyled
  // old-reddit's markup (capitalised labels, resized fonts: the "formatting errors"
  // reviewers saw, notably logged out). Drop them once we own the page and keep
  // dropping late arrivals. Only Reddit/Google stylesheet links and class-less
  // <style>s go: other extensions' styles (Dark Reader, Stylus…) carry a class.
  let nativeCssObserver = null;
  function isNativeCss(n) {
    if (!n || n.nodeType !== 1) return false;
    if (/^orr-/.test(n.id || "")) return false; // ours (e.g. the subreddit's own stylesheet, #orr-sub-css)
    if (n.tagName === "STYLE") return !n.hasAttribute("class");
    if (n.tagName === "LINK")
      return /(^|\s)stylesheet(\s|$)/i.test(n.getAttribute("rel") || "") &&
        /^https:\/\/([\w-]+\.)*(redditstatic\.com|reddit\.com|redditmedia\.com|gstatic\.com|google\.com)\//i.test(n.href || "");
    return false;
  }
  // Reddit's scripts keep running under the rebuilt page, and for logged-out visitors (from
  // the second page or so on) they open Google's "Sign in to Reddit with Google" prompt in
  // the corner (2026-11-17). Old reddit never did; drop it as it arrives (gone, not just
  // hidden: hidden, its automatic sign-in would carry on unseen). Chrome may show the same
  // prompt as its own browser popup instead, which no page script can reach.
  function isGoogleOneTap(n) {
    return !!n && n.nodeType === 1 && (n.id === "credential_picker_container" || n.id === "credential_picker_iframe");
  }
  function purgeNativeCss() {
    document.querySelectorAll("head > style, head > link, html > style, html > link, body > style, body > link").forEach((n) => {
      if (isNativeCss(n)) n.remove();
    });
    document.querySelectorAll("#credential_picker_container, #credential_picker_iframe").forEach((n) => n.remove());
    if (typeof MutationObserver === "undefined") return;
    if (!nativeCssObserver) {
      nativeCssObserver = new MutationObserver((muts) => {
        if (!active) return; // fell back to native Reddit → leave its styles alone
        muts.forEach((m) => m.addedNodes.forEach((n) => { if (isNativeCss(n) || isGoogleOneTap(n)) n.remove(); }));
      });
      if (document.head) nativeCssObserver.observe(document.head, { childList: true });
      nativeCssObserver.observe(document.documentElement, { childList: true });
    }
    // Reddit also lazy-loads component CSS as <link>s appended to <body> (seen in
    // Firefox); replaceBody swaps the body out, so re-arm on each new one.
    if (document.body) nativeCssObserver.observe(document.body, { childList: true });
  }

  // The page's own <body> wasn't parsed yet when ours went in — its <head> scripts were
  // still loading (old reddit's server-rendered pages: combined r/a+b listings). When the
  // parser gets there it adds a second <body>: Firefox shows both, and its scripts (old
  // reddit's own) would run. Drop it as it arrives; a detached body's scripts never run.
  let lateBodyObserver = null;
  function dropLateBodies() {
    if (lateBodyObserver || document.readyState !== "loading" || typeof MutationObserver === "undefined") return;
    lateBodyObserver = new MutationObserver((muts) => muts.forEach((m) => m.addedNodes.forEach((n) => {
      if (n.nodeName === "BODY" && n !== document.body && active) n.remove();
    })));
    lateBodyObserver.observe(document.documentElement, { childList: true });
    document.addEventListener("DOMContentLoaded", () => { lateBodyObserver.disconnect(); }, { once: true });
  }

  // New Reddit moves between pages without a reload (its own router), so a page left to
  // it — one we couldn't rebuild, or one we don't rebuild, like /settings — stayed new
  // Reddit through every link clicked from there until a hard refresh: "sometimes I see
  // new Reddit". Watch its page changes and rebuild the ones we can. After a few failed
  // tries in a row (Reddit refusing this connection, say), leave it be until a reload.
  let fallbackStreak = 0;
  let nativeNavWatched = false;
  let nativeNavLast = null; // the URL the watcher last saw (our own replaceState updates it too)
  function watchNativeNavigation() {
    if (nativeNavWatched) return;
    nativeNavWatched = true;
    nativeNavLast = location.pathname + location.search;
    const check = () => {
      const here = location.pathname + location.search;
      if (here === nativeNavLast) return;
      nativeNavLast = here;
      if (active || fallbackStreak >= 3 || location.hash === "#orr-native") return;
      const url = new URL(location.href);
      if (!isRebuiltRoute(url)) return;
      wireNav();
      try { history.scrollRestoration = "manual"; } catch (e) { /* ignore */ }
      showSkeleton();
      loadPage(url, true);
    };
    try {
      if (typeof navigation !== "undefined" && navigation.addEventListener) navigation.addEventListener("navigatesuccess", () => setTimeout(check, 0));
    } catch (e) { /* no Navigation API */ }
    setInterval(() => { if (active) keepVisits(false); check(); }, 1000); // (and for history changes the Navigation API doesn't report)
  }

  function replaceBody(body, title) {
    fallbackStreak = 0;
    teardownInfinite();
    teardownMores();
    const fresh = document.createElement("body");
    fresh.className = body.className;
    fresh.innerHTML = body.inner;
    if (document.body) document.documentElement.replaceChild(fresh, document.body);
    else {
      document.documentElement.appendChild(fresh);
      dropLateBodies();
    }
    document.documentElement.classList.add("orr-rebuilt");
    saveRedditTokens(); // (before Reddit's stylesheet goes: see mountApps)
    purgeNativeCss();
    try {
      document.title = title;
    } catch (e) {
      /* ignore */
    }
    afterRender();
  }

  function renderInto(route, json, params) {
    const startCount = params.after ? parseInt(params.count || "25", 10) : 0;
    const sinceUtc = windowSince(params); // custom "last N hours/days" window (null otherwise)
    const body = buildBody(route, json, { startCount, t: params.t, days: params.days, hours: params.hours, lastVisit: params.lastVisit, sinceUtc, me: meCached });
    const sub = route.scope === "front" ? "reddit" : "r/" + route.sub;
    replaceBody(body, sub + " — old reddit");
    patchHeader();
    if (route.scope === "sub") rememberSub(route.sub);
    loadSidebar(route); // async, fills .side when about/rules arrive

    const l0 = (json && json.data) || {};
    const showSub = route.scope === "front" || route.scope === "multi" || route.combined || route.sub === "all" || route.sub === "popular";
    let kids0 = (l0.children || []).filter((c) => c.kind === "t3");
    if (sinceUtc) kids0 = kids0.filter((c) => (c.data.created_utc || 0) >= sinceUtc);
    const count0 = startCount + kids0.length; // match buildBody's displayed count so ranks stay continuous
    // A custom window ("last N hours/days", "since last visit") is cut from Reddit's next-larger
    // range, which top/controversial rank by score, not age: its posts are scattered through
    // that whole range, so every page of it has to be read. The "loading more…" line says how
    // far that's got.
    const win = sinceUtc ? {
      label: params.t === "lastvisit" ? "since last visit" : params.hours ? "last " + params.hours + " hours" : "last " + params.days + " days",
      range: (TIMES.find((x) => x[0] === windowBucket(params)) || [, "the larger range"])[1],
      pages: 1, read: (l0.children || []).filter((c) => c.kind === "t3").length, kept: kids0.length,
    } : null;
    const winNote = () => "read " + win.read + " posts of the " + win.range + " (" + win.pages +
      (win.pages === 1 ? " page" : " pages") + "), " + win.kept + " from the " + win.label;
    setupInfinite(
      async (after, count) => {
        const j = await fetchListing(route, { after, count, t: params.t, days: params.days, hours: params.hours, lastVisit: params.lastVisit });
        // Skip posts already on the page: "hot" re-ranks between page fetches, so a
        // post can resurface on a later page (seen live on busy subs).
        const got = (((j && j.data) || {}).children || []).filter((c) => c.kind === "t3");
        let kids = got.filter((c) => !document.getElementById("thing_" + c.data.name));
        if (sinceUtc) kids = kids.filter((c) => (c.data.created_utc || 0) >= sinceUtc);
        const html = kids
          .map((c, i) => buildItem(c.data, { rank: count + 1 + i, odd: (count + i) % 2 === 0, showSub, expandoButton: true }))
          .join("");
        if (win) { win.pages++; win.read += got.length; win.kept += kids.length; }
        return { itemsHtml: html, after: ((j && j.data) || {}).after, addedCount: kids.length, note: win ? winNote() : "" };
      },
      l0.after,
      count0,
      "no more posts"
    );
    if (win && infState) { infState.note = winNote(); setInfMsg(infState, infLoadingText(infState), false); }
  }

  const aboutCache = new Map(); // sub (lowercase) -> { v, t }
  const ABOUT_TTL = 300000; // 5 min

  async function fetchAboutRules(sub) {
    if (jsonBlocked) return { about: null, rules: null }; // logged-out: these .json calls would just 403
    if (oldSiteLow()) return { about: null, rules: null }; // (extras: the old site's minute is nearly spent)
    const key = sub.toLowerCase();
    const hit = aboutCache.get(key);
    if (hit && Date.now() - hit.t < ABOUT_TTL) return hit.v;
    const base = location.origin + "/r/" + encodeURIComponent(sub);
    const get = (u) =>
      redditFetch(u)
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null);
    const [about, rules] = await Promise.all([
      get(base + "/about.json?raw_json=1"),
      get(base + "/about/rules.json?raw_json=1"),
    ]);
    const v = { about, rules };
    aboutCache.set(key, { v, t: Date.now() });
    return v;
  }

  async function loadSidebar(route) {
    if (!route || route.scope !== "sub") return;
    const sub = route.sub;
    // No single sidebar for aggregate/multireddit listings.
    if (!sub || sub === "all" || sub === "popular" || /[+\-]/.test(sub)) return;
    const side = document.querySelector(".side"); // this page's — a later nav swaps the body
    const oldP = fetchOldSub(sub); // old reddit's own page for the sub: its sidebar + look
    let v;
    try {
      v = await fetchAboutRules(sub);
    } catch (e) {
      v = null;
    }
    const old = await oldP;
    if (old && side && side.isConnected) {
      side.insertAdjacentHTML("beforeend", buildOldSidebar(old, v && v.about));
      fixBodyLinks(side);
      const pn = document.querySelector("#header .pagename a");
      if (pn && pn.textContent.toLowerCase() === old.name.toLowerCase()) pn.textContent = old.name; // its own capitals
      applyOldSubLook(old);
      return;
    }
    if (!v) return;
    let html = v && v.about && v.about.data ? buildSidebar(v.about, v.rules) : "";
    if (!html && (jsonBlocked || oldSiteLow())) {
      const rail = await fetchRail(sub); // logged out: about.json is blocked (or the old site's minute is spent)
      if (rail) html = buildRailSidebar(rail);
    }
    if (html && side && side.isConnected) { side.insertAdjacentHTML("beforeend", html); fixBodyLinks(side); }
  }

  // ---- a subreddit's own look: old reddit's page for it, its stylesheet, its header ----
  const oldSubCache = new Map(); // sub (lowercase) -> Promise<old | null>, for this page's life
  // Old reddit's page for a subreddit refused (403). Logged out, Reddit sometimes refuses them
  // all for hours while new Reddit's own pages still come ("blocked by network security", a
  // 190 KB page; seen 2026-12-15), and a private or banned subreddit's is refused for good.
  // Each page used to ask again, twice (the look's early fetch and the sidebar). Now a
  // subreddit refused twice in a row isn't asked again for a while, nor is any subreddit once
  // two in a row were refused. (One refusal is allowed: an early fetch during Reddit's
  // first-visit browser check gets nothing, and the sidebar asks again.) Any answer clears it.
  const OLD_REFUSED_MS = 10 * 60000;
  const oldRefused = { subs: new Map(), until: 0 }; // subs: key → { n: refusals in a row, until }, since the last answer
  function oldSubRefused(key) {
    const now = Date.now(), r = oldRefused.subs.get(key);
    return now < oldRefused.until || !!(r && now < r.until);
  }
  function noteOldSubAnswer(key, refused) {
    if (!refused) { oldRefused.subs.clear(); oldRefused.until = 0; return; }
    const r = oldRefused.subs.get(key) || { n: 0, until: 0 };
    if (++r.n >= 2) r.until = Date.now() + OLD_REFUSED_MS;
    oldRefused.subs.set(key, r);
    if (oldRefused.subs.size >= 2) oldRefused.until = Date.now() + OLD_REFUSED_MS;
  }
  function fetchOldSub(sub) {
    const key = sub.toLowerCase();
    if (oldSubCache.has(key)) return oldSubCache.get(key);
    // An extra on the old site (its own page for the sub): not while its minute is nearly spent,
    // nor while it's refusing (the sidebar is new Reddit's then, and the look the one remembered, if any).
    if (oldSiteLow() || oldSubRefused(key)) return Promise.resolve(null);
    const p = (async () => {
      const get = (name) => redditFetch(location.origin + "/r/" + encodeURIComponent(name) + "+" + encodeURIComponent(name) + "/",
        { credentials: "include", headers: { Accept: "text/html" } });
      let res = await get(sub);
      // Not in the subreddit's own capitals (an address typed in lowercase): Reddit sends
      // that to new Reddit's /r/<Name>/ — ask again with the name it gave.
      const m = res.ok && res.redirected ? /^\/r\/([A-Za-z0-9_]+)\/?$/.exec(new URL(res.url).pathname) : null;
      if (m && m[1] !== sub && m[1].toLowerCase() === key) {
        try { if (res.body) res.body.cancel(); } catch (e) { /* not needed */ }
        res = await get(m[1]);
      }
      if (res.status === 403 || res.ok) noteOldSubAnswer(key, res.status === 403);
      if (!res.ok) {
        try { if (res.body) res.body.cancel(); } catch (e) { /* not needed */ }
        return null;
      }
      // The sidebar, then the listing (its rows show the sub's thumbnail / flair settings):
      // stop at the listing's end — the footer isn't needed.
      let text = "";
      const reader = res.body && res.body.getReader ? res.body.getReader() : null;
      if (!reader) text = await res.text();
      else {
        const dec = new TextDecoder();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          const from = Math.max(0, text.length - 30);
          text += dec.decode(value, { stream: true });
          if (text.indexOf('class="nav-buttons"', from) >= 0 || text.length > 1.5e6) { reader.cancel().catch(() => {}); break; }
        }
      }
      return oldSubFromHtml(text);
    })().catch(() => null);
    oldSubCache.set(key, p);
    // (nothing usable — e.g. asked while Reddit's browser check was still running on a first
    // visit (prefetchSubLook asks early): don't keep that, so the sidebar asks again)
    p.then((v) => { if (!v && oldSubCache.get(key) === p) oldSubCache.delete(key); });
    if (oldSubCache.size > 60) oldSubCache.delete(oldSubCache.keys().next().value);
    return p;
  }
  // The stylesheet's text (Reddit's page policy refuses a <link> to its media host, but
  // that host lets www.reddit.com read it), inlined like old reddit applied it: last.
  const subCssCache = new Map(); // href -> Promise<string>
  function fetchSubCss(href) {
    if (!href) return Promise.resolve("");
    if (!subCssCache.has(href)) {
      subCssCache.set(href, fetch(href, { credentials: "omit" })
        .then((r) => (r.ok && /text\/css/i.test(r.headers.get("content-type") || "") ? r.text() : ""))
        .then((t) => (t.length < 2e6 ? t : ""))
        .catch(() => ""));
    }
    return subCssCache.get(href);
  }
  const SUB_THEME_KEEP = 30; // looks remembered across page loads (no flash of the plain look)
  function subOfPath(pathname) {
    const m = /^\/r\/([A-Za-z0-9_]+)(\/|$)/.exec(pathname || "");
    return m && m[1].toLowerCase() !== "all" && m[1].toLowerCase() !== "popular" ? m[1].toLowerCase() : "";
  }
  // Put the current look on the page, or take it off: a subreddit's stylesheet and header
  // image show unless they're turned off, or night mode / high contrast is on (they'd fight).
  function syncSubTheme() {
    const root = document.documentElement;
    if (!root) return;
    const on = !!subTheme && subStyleOn && !nightModeOn && !root.classList.contains("orr-contrast");
    let st = document.getElementById("orr-sub-css");
    if (on && subTheme.css) {
      if (!st) { st = document.createElement("style"); st.id = "orr-sub-css"; }
      if (st.textContent !== subTheme.css) st.textContent = subTheme.css;
      const head = document.head || root;
      if (head.lastElementChild !== st) head.appendChild(st);
    } else if (st) st.remove();
    root.classList.toggle("orr-substyle", on);
    root.classList.toggle("orr-nothumbs", !!subTheme && subTheme.thumbs === false);
    placeFlairs(document);
    const hbl = document.getElementById("header-bottom-left");
    if (!hbl) return;
    const def = hbl.querySelector("a.default-header");
    let a = document.getElementById("header-img-a");
    if (on && subTheme.header) {
      if (!a) {
        a = document.createElement("a");
        a.id = "header-img-a";
        a.appendChild(document.createElement("img")).id = "header-img";
        hbl.insertBefore(a, hbl.firstChild);
      }
      a.href = "/r/" + subTheme.name + "/";
      const img = a.firstElementChild;
      if (img.getAttribute("src") !== subTheme.header.src) img.src = subTheme.header.src;
      img.alt = subTheme.header.alt || subTheme.name;
      if (subTheme.header.title) img.title = subTheme.header.title; else img.removeAttribute("title");
      if (def) { def.hidden = true; def.removeAttribute("id"); def.dataset.orrDefaultHeader = "1"; }
    } else {
      if (a) a.remove();
      const d0 = hbl.querySelector("a[data-orr-default-header]");
      if (d0) { d0.hidden = false; d0.id = "header-img"; }
    }
  }
  // A subreddit's flair settings on its posts: before the title where it puts them there,
  // and the .linkflair-<class> its stylesheet colors (from the class that text had on
  // its own page). Rows added later get it too (enhanceNewItems).
  function placeFlairs(scope) {
    if (!subTheme) return;
    const root = scope && scope.querySelectorAll ? scope : document;
    root.querySelectorAll("#siteTable .thing.link p.title > .orr-linkflair:not([data-orr-placed])").forEach((lab) => {
      lab.setAttribute("data-orr-placed", "1");
      const ta = lab.parentElement.querySelector(":scope > a.title");
      if (subTheme.flairLeft && ta) { ta.before(lab); lab.after(document.createTextNode(" ")); }
      const cls = (subTheme.flairClasses || {})[lab.textContent.replace(/\s+/g, " ").trim().toLowerCase()];
      const thing = lab.closest(".thing");
      if (cls && /^[\w-]{1,40}$/.test(cls) && thing) thing.classList.add("linkflair", "linkflair-" + cls);
    });
  }
  // On every page: keep the look of the subreddit we're in (from memory or the copy kept
  // in storage — no plain-look flash), drop it anywhere else.
  function refreshSubTheme() {
    const key = subOfPath(location.pathname);
    if (!key) { if (subTheme) { subTheme = null; } syncSubTheme(); return; }
    if (subTheme && subTheme.key === key) { syncSubTheme(); return; }
    subTheme = null;
    syncSubTheme();
    try {
      storedLook(key).then((t) => {
        if (t) storedLooks.add(key);
        if (t && !subTheme && subOfPath(location.pathname) === key) { subTheme = t; syncSubTheme(); }
      }).catch(() => {});
    } catch (e) { /* no storage: the look arrives with the sidebar */ }
  }
  // A subreddit's remembered look: kept (logged in) or this browser session's (logged out).
  async function storedLook(key) {
    const k = "orrSubTheme:" + key;
    const [l, s] = await Promise.all([Promise.resolve(api.storage.local.get(k)).catch(() => ({})), sessionArea.get([k])]);
    return (s && s[k]) || (l && l[k]) || null;
  }
  function lookOf(old, css) {
    return { key: old.name.toLowerCase(), name: old.name, css, header: old.header, thumbs: old.thumbs, flairLeft: old.flairLeft, flairClasses: old.flairClasses || {} };
  }
  const storedLooks = new Set(); // subs whose look is in storage already (read or written this page)
  // A subreddit's look arriving after its page showed moved the whole page down (its header
  // and stylesheet: ~115px on r/AskReddit, with nothing to anchor the scroll to at the top).
  // So it's fetched as the page starts loading, alongside the page's own content — from
  // storage after the first visit, else from old reddit's page for the subreddit (the same
  // fetch the sidebar uses), its stylesheet and its header image — and put on before the page
  // shows (subLookReady, from ensureCss). On a first visit it's usually in by then; the page
  // waits SUB_LOOK_WAIT at most, and a look later than that goes on when it comes, as before.
  const SUB_LOOK_WAIT = 700; // ms a page, its own content in, may wait for its subreddit's look
  const subLooks = new Map(); // sub key → Promise<look | null>
  function prefetchSubLook(pathname) {
    const key = subOfPath(pathname);
    if (!key || (subTheme && subTheme.key === key) || subLooks.has(key)) return;
    const p = (async () => {
      let t = null;
      try {
        t = await storedLook(key);
        if (t) storedLooks.add(key);
      } catch (e) { /* no storage: from the network */ }
      if (!t && !rateLimitedLately() && !oldSiteLow()) { // (after a 429, or the old site's minute nearly spent, the page's own fetch goes first)
        const old = await fetchOldSub((/^\/r\/([A-Za-z0-9_]+)/.exec(pathname) || [])[1] || key); // (its capitals as written)
        if (old) t = lookOf(old, await fetchSubCss(old.css));
      }
      // its header picture, loaded before it goes on the page: shown at once, at its size
      if (t && t.header && t.header.src) await preloadImage(t.header.src, 1500);
      return t;
    })().catch(() => null);
    subLooks.set(key, p);
    p.then((t) => { if (!t && subLooks.get(key) === p) subLooks.delete(key); }); // (none: ask again next time)
    if (subLooks.size > 20) subLooks.delete(subLooks.keys().next().value);
  }
  function preloadImage(src, ms) {
    return new Promise((resolve) => {
      const im = new Image();
      im.onload = im.onerror = () => resolve();
      setTimeout(resolve, ms);
      im.src = src;
    });
  }
  async function subLookReady() {
    const key = subOfPath(location.pathname);
    const p = key && subLooks.get(key);
    if (!p || (subTheme && subTheme.key === key)) return;
    if (!subStyleOn || nightModeOn || document.documentElement.classList.contains("orr-contrast")) return; // (it wouldn't show)
    const t = await Promise.race([p, sleep(SUB_LOOK_WAIT).then(() => null)]);
    if (t && subOfPath(location.pathname) === key && !(subTheme && subTheme.key === key)) subTheme = t; // (refreshSubTheme puts it on)
  }
  // The subreddit's own page came back: apply its look and remember it for next time.
  async function applyOldSubLook(old) {
    const key = old.name.toLowerCase();
    const css = await fetchSubCss(old.css);
    if (subOfPath(location.pathname) !== key) return; // moved on meanwhile
    const t = lookOf(old, css);
    const same = subTheme && JSON.stringify(subTheme) === JSON.stringify(t);
    subTheme = t;
    syncSubTheme();
    subLooks.set(key, Promise.resolve(t)); // (the latest, for a later page of it in this tab)
    if (same && storedLooks.has(key)) return;
    storedLooks.add(key);
    try {
      const area = areaOf(await recordsArea()); // (logged out: this browser session only)
      const r = await area.get({ orrSubThemeIdx: [] });
      let idx = ((r && r.orrSubThemeIdx) || []).filter((k) => k !== key).concat(key);
      const drop = idx.length > SUB_THEME_KEEP ? idx.slice(0, idx.length - SUB_THEME_KEEP) : [];
      idx = idx.slice(-SUB_THEME_KEEP);
      await area.set({ ["orrSubTheme:" + key]: t, orrSubThemeIdx: idx });
      if (drop.length) await area.remove(drop.map((k) => "orrSubTheme:" + k));
    } catch (e) { /* remembered for this page only */ }
  }

  async function fetchRail(sub) {
    const key = "rail:" + sub.toLowerCase();
    const hit = aboutCache.get(key);
    if (hit && Date.now() - hit.t < ABOUT_TTL) return hit.v;
    let v = null;
    try {
      v = railFromHtml(await fetchHtmlDoc("/svc/shreddit/feeds/subreddit-right-rail?name=" + encodeURIComponent(sub)));
    } catch (e) {
      /* no sidebar */
    }
    aboutCache.set(key, { v, t: Date.now() });
    return v;
  }

  function renderError(status) {
    pendingScrollRestore = null; // a failed nav must not scroll the error/old page
    const st = document.getElementById("siteTable");
    const msg = "Classic Layout for Reddit: couldn't load this page from Reddit (" + (status || "network error") + ") — try again in a moment.";
    if (st) st.innerHTML = `<div class="thing"><div class="entry"><p>${esc(msg)}</p></div></div>`;
  }

  // An in-page navigation whose data Reddit refused (e.g. a user page while logged
  // out — there's no HTML fallback for those): hand the URL to a real page load
  // instead of stranding the reader on an error stub. pushState already put this
  // URL in history, so replace() rather than add a duplicate entry; the reload's
  // first-load path then falls back to native Reddit. Transient failures (rate
  // limit / 5xx / network) keep the in-page message — a reload would hit the same wall.
  function failNav(url, status) {
    if (isTransient(status)) {
      renderError(status);
      unhideGuard();
      return;
    }
    try {
      location.replace(url.href);
    } catch (e) {
      renderError(status);
      unhideGuard();
    }
  }

  // A combined listing (r/a+b) that couldn't be loaded. Reddit serves those only from old
  // reddit's own pages, and logged out it has taken to refusing them ("You've been blocked by
  // network security", even with the add-on off; seen 2026-12-16), while each subreddit's own
  // page still comes. Reddit's page stays, below a band that links each subreddit on its own.
  function showCombinedHelp(route) {
    const subs = Array.from(new Set(route.sub.split("+").filter((s) => /^[A-Za-z0-9_]+$/.test(s))));
    if (subs.length < 2) return;
    const put = () => {
      if (!document.body || document.getElementById("orr-combined-help")) return;
      const box = document.createElement("div");
      box.id = "orr-combined-help";
      box.setAttribute("role", "note");
      box.style.cssText = "position:relative;z-index:2147483647;box-sizing:border-box;width:100%;padding:12px 16px;" +
        "background:#eff7ff;border-bottom:1px solid #5f99cf;color:#222;font:13px/1.5 verdana,arial,helvetica,sans-serif;text-align:left";
      const p = document.createElement("p");
      p.style.cssText = "margin:0 0 6px";
      p.textContent = "It seems that Reddit blocked this multi-reddit. The subreddits in it might still be available on their own:";
      const list = document.createElement("p");
      list.style.cssText = "margin:0";
      subs.forEach((s, i) => {
        if (i) list.append(" · ");
        const a = document.createElement("a");
        a.href = "/r/" + s + "/";
        a.textContent = "r/" + s;
        a.style.cssText = "color:#0079d3;font-weight:bold;text-decoration:none";
        list.append(a);
      });
      box.append(p, list);
      document.body.prepend(box);
    };
    if (document.body) put();
    else document.addEventListener("DOMContentLoaded", put, { once: true });
  }

  async function loadListing(url, firstLoad) {
    const route = ORR.isListingRoute(url);
    if (!route) return;
    const params = {
      after: url.searchParams.get("after"),
      before: url.searchParams.get("before"),
      count: url.searchParams.get("count"),
      t: url.searchParams.get("t"),
      days: url.searchParams.get("days"),
      hours: url.searchParams.get("hours"),
    };
    // A visit to the subreddit (see startVisit): its sort tabs, its threads, links out of
    // those and Back again are all one visit.
    const subKey = route.scope === "sub" && route.sub ? nameKey(route.sub) : null;
    const arriving = !!subKey && !inVisit("orrVisits", subKey);
    const tracked = !!subKey && !/^(all|popular)$/.test(subKey);
    // when your previous visit to this subreddit ended (0 = first): "since last visit" on top
    const since = arriving ? (tracked && Number((dataCache.subVisits || {})[subKey])) || 0 : visitsOf("orrVisits")[subKey] || 0;
    if (arriving) startVisit("orrVisits", subKey, since);
    params.lastVisit = tracked ? since : 0;
    // A visit to this listing (any listing; its sort tabs, its threads and Back again are one
    // visit), for "Hide posts you've seen": posts seen before it started are hidden, ones seen
    // during it stay — they don't vanish when you come Back from a post.
    const seenKey = subKey ? "/r/" + subKey : (route.homeBase || "/").toLowerCase();
    if (!inVisit("orrSeen", seenKey)) startVisit("orrSeen", seenKey, Math.floor(nowMsNow() / 1000));
    seenCut = visitsOf("orrSeen")[seenKey] || 0;
    // Per-subreddit default sort/time for a bare /r/{sub}, when a visit starts. Not within
    // one: the "hot" tab's href is the same bare URL (it would bounce straight back to the
    // default), and Back/Forward gives you the page you left.
    const sp = arriving ? subPrefOf(subKey) : null;
    if (sp && sp.sort && sp.sort !== "hot" && /^\/r\/[^/]+\/?$/.test(url.pathname) && !params.after && !params.before && !params.t && !params.days && !params.hours) {
      route.sort = sp.sort;
      route.basePath = "/r/" + route.sub + "/" + sp.sort;
      if (sp.t && (sp.sort === "top" || sp.sort === "controversial")) params.t = sp.t;
      try {
        history.replaceState(history.state, "", route.basePath + "/" + (params.t ? "?t=" + params.t : ""));
        nativeNavLast = location.pathname + location.search; // (ours: not new Reddit navigating)
      } catch (e) {}
    }
    hideGuard();
    // Safety: if a fetch truly hangs on first load, never leave the page blank —
    // reveal new Reddit after a timeout (generous, since we retry rate-limits).
    let watchdog = null, gaveUp = false;
    if (firstLoad) watchdog = setTimeout(() => { if (!active) { gaveUp = true; unhideGuard(); } }, 25000);
    // On first load, retry transient failures (429/5xx/network) with backoff instead
    // of immediately falling back to new Reddit — that fallback was the main cause of
    // "sometimes I still see the new stuff" when Reddit rate-limits the .json.
    let json = null, lastStatus = 0;
    for (let attempt = 0; ; attempt++) {
      if (gaveUp) return; // watchdog already revealed new Reddit
      try {
        json = await fetchListing(route, params);
        break;
      } catch (err) {
        lastStatus = err.status || 0;
        if (!firstLoad || !isTransient(lastStatus) || attempt >= 3) break;
        setSkeletonMsg("Reddit is busy — retrying… (" + (attempt + 1) + "/3)");
        await sleep(backoffMs(attempt + 1, err.retryAfter));
      }
    }
    if (watchdog) clearTimeout(watchdog);
    if (gaveUp) return;
    if (!json) {
      if (firstLoad) {
        fallBack("couldn't load the listing", { status: lastStatus }); // give up → new Reddit
        if (route.combined) showCombinedHelp(route);
      } else failNav(url, lastStatus);
      return;
    }
    // subVisits[sub]: when you last looked at its listing (unix s) — where this visit ends, so far.
    // Only once the listing has come. Reddit's browser check loads a page twice (the first copy
    // goes to ?solution=…&js_challenge=1 and back): written as the first copy started, it was
    // the second copy's previous visit, and "since last visit" said a second ago.
    if (tracked) putRecord("subVisits", subKey, Math.floor(nowMsNow() / 1000), 500);
    await ensureCss();
    if (json.orr_adult && !(await over18Confirmed())) {
      // logged-out adult community: old reddit's one-click "over 18?" gate first
      showAgeGate(route.sub, false, () => { try { renderInto(route, json, params); } catch (e) { /* stay on the gate */ } });
      unhideGuard();
      return;
    }
    // Never leave the page hidden if a render helper throws on some odd payload.
    try {
      // Set before rendering, not after: the delegated click handler in wireNav()
      // drops clicks while active is still false, and what afterRender() starts may
      // click (expandImagesPass and applySubPrefs' autoExpand once synthesized
      // clicks, and those posts silently never expanded on a page's first load;
      // they call setExpando directly now).
      active = true;
      renderInto(route, json, params);
    } catch (e) {
      fallBack("couldn't build the listing — " + String((e && e.message) || e).slice(0, 80)); // rather than a blank page
    }
    unhideGuard();
  }

  async function loadComments(url, firstLoad) {
    const cr = ORR.isCommentsRoute(url);
    if (!cr) return;
    // per-subreddit comment-sort memory: fall back to the sub's remembered sort.
    let sort = url.searchParams.get("sort");
    if (!sort && cr.sub && dataCache.commentSorts) sort = dataCache.commentSorts[cr.sub.toLowerCase()] || null;
    // Same pathname as the comments page we just rendered → this is a sort-order
    // change on the thread the user is already reading, not a fresh visit (see
    // markNewComments). loadPage() clears lastCommentsPathname on navigating
    // anywhere else, so a genuine later re-visit to the same thread isn't
    // mistaken for this.
    commentsResortInPlace = url.pathname === lastCommentsPathname;
    lastCommentsPathname = url.pathname;
    hideGuard();
    let watchdog = null;
    // (longer than the JSON path needs: a logged-out load reads the ~1MB thread HTML)
    if (firstLoad) watchdog = setTimeout(() => { if (!active) unhideGuard(); }, 15000);
    let data;
    try {
      if (noJson()) {
        data = await fetchCommentsHtml(url.pathname, sort, cr.commentId);
      } else {
        const q = new URLSearchParams({ raw_json: "1", limit: "200" });
        if (sort) q.set("sort", sort);
        const jsonUrl = location.origin + url.pathname.replace(/\/$/, "") + "/.json?" + q.toString();
        const res = await redditFetch(jsonUrl).catch(() => null);
        if (isJsonBlock(res)) {
          jsonBlocked = true;
          data = await fetchCommentsHtml(url.pathname, sort, cr.commentId);
        } else if (!res || isTransient(res.status)) {
          // Refused for now (429: the old site's minute is spent) or a hiccup. This used to
          // show new Reddit's page at once; the thread's own page (new Reddit's HTML, what a
          // logged-out visit reads) usually still answers.
          data = await fetchCommentsHtml(url.pathname, sort, cr.commentId);
        } else {
          if (!res.ok) {
            const e = new Error("HTTP " + res.status);
            e.status = res.status;
            throw e;
          }
          data = await res.json();
        }
      }
    } catch (err) {
      if (watchdog) clearTimeout(watchdog);
      if (firstLoad) {
        fallBack("couldn't load the thread", err);
      } else {
        failNav(url, err.status || 0);
      }
      return;
    }
    if (watchdog) clearTimeout(watchdog);
    await ensureCss();
    const render = () => {
      const body = buildCommentsBody(data, { sub: cr.sub, permalink: url.pathname, sort, me: meCached, singleComment: !!cr.commentId });
      active = true; // before replaceBody(): see loadListing's comment on why
      const restoreY = pendingScrollRestore; // (afterRender scrolls there: a Back to this thread)
      replaceBody(body, (body.sub ? "r/" + body.sub : "reddit") + " — comments");
      primeFirstScreen(restoreY); // before the page shows: it may hide the comments a moment
      unhideGuard();
      patchHeader();
      const realSub = body.sub || cr.sub;
      rememberSub(realSub);
      rememberCommentSort(realSub, sort);
      addOtherDiscussions(data);
      addMarkUnreadButton();
      loadSidebar({ scope: "sub", sub: realSub });
      checkCommentBlock(realSub); // banned / approved users only → say so instead of a comment box
    };
    const post = data && data[0] && data[0].data && data[0].data.children && data[0].data.children[0] && data[0].data.children[0].data;
    if (jsonBlocked && post && post.over_18 && !(await over18Confirmed())) {
      // logged-out adult post: old reddit's one-click "over 18?" gate first
      showAgeGate(post.subreddit || cr.sub, true, render);
      unhideGuard();
      return;
    }
    render();
  }

  async function loadUser(url, firstLoad) {
    const ur = ORR.isUserRoute(url);
    if (!ur) return;
    const rawSort = url.searchParams.get("sort");
    const sort = USER_SORTS.indexOf(rawSort) >= 0 ? rawSort : null; // null → Reddit's default (new)
    const t = (sort === "top" || sort === "controversial") ? url.searchParams.get("t") : null;
    const params = { after: url.searchParams.get("after"), count: url.searchParams.get("count") };
    hideGuard();
    let watchdog = null;
    if (firstLoad) watchdog = setTimeout(() => { if (!active) unhideGuard(); }, 8000);
    let json;
    try {
      if (noJson()) {
        json = await fetchUserHtml(ur, sort, t, params.after);
      } else {
        const q = new URLSearchParams({ raw_json: "1", limit: "25" });
        if (sort) q.set("sort", sort);
        if (t) q.set("t", t);
        if (params.after) {
          q.set("after", params.after);
          q.set("count", params.count || "25");
        }
        const jsonUrl = location.origin + ur.basePath + "/.json?" + q.toString();
        const res = await redditFetch(jsonUrl).catch(() => null);
        if (isJsonBlock(res)) {
          jsonBlocked = true; // logged out → Reddit's profile feed partials
          json = await fetchUserHtml(ur, sort, t, params.after);
        } else if (!res || isTransient(res.status)) {
          json = await fetchUserHtml(ur, sort, t, params.after); // (refused for now: see loadComments)
        } else {
          if (!res.ok) {
            const e = new Error("HTTP " + res.status);
            e.status = res.status;
            throw e;
          }
          json = await res.json();
        }
      }
    } catch (err) {
      if (watchdog) clearTimeout(watchdog);
      if (firstLoad) {
        fallBack("couldn't load the profile", err);
      } else {
        failNav(url, err.status || 0);
      }
      return;
    }
    if (watchdog) clearTimeout(watchdog);
    await ensureCss();
    await fetchMe(); // (your own profile gets the saved / upvoted / downvoted / hidden tabs)
    if (json.orr_adult && !(await over18Confirmed())) {
      // logged-out profile that's mostly adult posts: the same one-click "over 18?" gate
      showAgeGate(null, false, () => renderUser(ur, json, params, sort, t), "profile");
      unhideGuard();
      return;
    }
    renderUser(ur, json, params, sort, t);
  }

  function renderUser(ur, json, params, sort, t) {
    const startCount = params.after ? parseInt(params.count || "25", 10) : 0;
    active = true; // before replaceBody(): see loadListing's comment on why
    replaceBody(buildUserPage(ur, json, { startCount, me: meCached, sort, t }), "u/" + ur.name + " — old reddit");
    unhideGuard();
    patchHeader();
    loadUserSidebar(ur.name);

    const l0 = (json && json.data) || {};
    const c0 = startCount + (l0.children || []).length;
    setupInfinite(
      async (after, count) => {
        let j2;
        if (noJson()) {
          j2 = await fetchUserHtml(ur, sort, t, after);
        } else {
          const q = new URLSearchParams({ raw_json: "1", limit: "25", after, count: String(count) });
          if (sort) q.set("sort", sort);
          if (t) q.set("t", t);
          const r2 = await redditFetch(location.origin + ur.basePath + "/.json?" + q.toString());
          if (!r2.ok) { const e = new Error("HTTP " + r2.status); e.status = r2.status; e.retryAfter = retryAfterOf(r2); throw e; }
          j2 = await r2.json();
        }
        // (skip anything already on the page — the feed can shift between pages)
        const kids = (((j2 && j2.data) || {}).children || []).filter((c) => !c.data || !document.getElementById("thing_" + c.data.name));
        const html = kids
          .map((c, i) => {
            if (c.kind === "t3") return buildItem(c.data, { rank: count + 1 + i, odd: (count + i) % 2 === 0, showSub: true, expandoButton: true });
            if (c.kind === "t1") return buildUserComment(c.data, {});
            return "";
          })
          .join("");
        return { itemsHtml: html, after: ((j2 && j2.data) || {}).after, addedCount: kids.length };
      },
      l0.after,
      c0,
      ur.section === "submitted" ? "no more posts" : ur.section === "comments" ? "no more comments"
        : ur.section === "overview" ? "no more posts or comments" : "nothing more here"
    );
  }

  async function loadUserSidebar(name) {
    const side = document.querySelector(".side"); // this page's — a later nav swaps the body
    try {
      let about = null;
      if (noJson()) {
        // logged out: about.json is blocked; the user hover-card partial has the same basics
        const h = await hoverPartial("user", name);
        if (h) about = { data: { name: h.name || name, link_karma: h.postKarma, comment_karma: h.commentKarma, created_utc: h.created } };
      } else {
        const res = await redditFetch(location.origin + "/user/" + encodeURIComponent(name) + "/about.json?raw_json=1");
        if (!res.ok) return;
        about = await res.json();
      }
      if (side && side.isConnected && about && about.data) side.insertAdjacentHTML("beforeend", buildUserSidebar(about));
    } catch (e) {
      /* ignore */
    }
  }

  async function loadSearch(url, firstLoad) {
    const route = ORR.isSearchRoute(url);
    if (!route) return;
    const params = {
      q: url.searchParams.get("q") || "",
      sort: url.searchParams.get("sort") || "relevance",
      t: url.searchParams.get("t") || "all",
      restrict_sr: url.searchParams.get("restrict_sr") === "1" || url.searchParams.get("restrict_sr") === "on",
      after: url.searchParams.get("after"),
      before: url.searchParams.get("before"),
      count: url.searchParams.get("count"),
    };
    hideGuard();
    let watchdog = null;
    if (firstLoad) watchdog = setTimeout(() => { if (!active) unhideGuard(); }, 8000);
    let json;
    try {
      json = await fetchSearch(route, params);
    } catch (err) {
      if (watchdog) clearTimeout(watchdog);
      if (firstLoad) {
        fallBack("couldn't load the search results", err);
      } else {
        failNav(url, err.status || 0);
      }
      return;
    }
    if (watchdog) clearTimeout(watchdog);
    await ensureCss();
    // (logged out, a "t3_…" after can't be followed: that's page 1 again)
    const startCount = params.after && (!noJson() || isPartialPath(params.after)) ? parseInt(params.count || "25", 10) || 0 : 0;
    active = true; // before replaceBody(): see loadListing's comment on why
    replaceBody(buildSearchPage(json, { route, params, startCount, me: meCached }), (params.q ? params.q + " — " : "") + "search — old reddit");
    unhideGuard();
    patchHeader();

    const l0 = (json && json.data) || {};
    const c0 = startCount + (l0.children || []).filter((c) => c.kind === "t3").length;
    setupInfinite(
      async (after, count) => {
        const j2 = await fetchSearch(route, Object.assign({}, params, { after, before: null, count }));
        const kids = (((j2 && j2.data) || {}).children || []).filter((c) => c.kind === "t3");
        const html = kids
          .map((c, i) => buildItem(c.data, { rank: count + 1 + i, odd: (count + i) % 2 === 0, showSub: true, expandoButton: true }))
          .join("");
        return { itemsHtml: html, after: ((j2 && j2.data) || {}).after, addedCount: kids.length };
      },
      l0.after,
      c0,
      "no more results"
    );
  }

  let shownKey = "", shownHash = ""; // the page loaded (path + query) and the spot on it (#…): see popstate
  function loadPage(url, firstLoad) {
    shownKey = url.pathname + url.search;
    shownHash = url.hash || "";
    // Starting any navigation: stop the previous page's auto-load retry timers,
    // observers, and sentinel up front — otherwise a pending backoff retry could
    // fire after we've moved on and refetch the old page into the new/error DOM.
    // (replaceBody also tears down on the success path; this covers the case
    // where the new load errors out and never reaches replaceBody.)
    teardownInfinite();
    teardownMores();
    seenCut = 0; // (a listing sets its own: see loadListing)
    if (seenObs) { seenObs.disconnect(); seenTimers.forEach((t) => clearTimeout(t)); seenTimers.clear(); } // (the old page's posts)
    if (autoplayObserver) { autoplayObserver.disconnect(); autoplayObserver = null; }
    if (readAbort) { readAbort.abort(); readAbort = null; } // (the "read" page's check in flight)
    prefetchSubLook(url.pathname); // (alongside the page's own fetch: see subLookReady)
    // Leaving comments entirely (not just re-sorting) — a later return to the
    // same thread should count as a genuine fresh visit again.
    if (!ORR.isCommentsRoute(url)) lastCommentsPathname = null;
    if (ORR.isListingRoute(url)) return loadListing(url, firstLoad);
    if (ORR.isCommentsRoute(url)) return loadComments(url, firstLoad);
    if (ORR.isUserRoute(url)) return loadUser(url, firstLoad);
    if (ORR.isSearchRoute(url)) return loadSearch(url, firstLoad);
    if (ORR.isWikiRoute && ORR.isWikiRoute(url)) return loadWiki(url, firstLoad);
    if (ORR.isMessageRoute && ORR.isMessageRoute(url)) return loadMessages(url, firstLoad);
    if (ORR.isReadRoute && ORR.isReadRoute(url)) return loadRead(url, firstLoad);
    if (ORR.isSavedRoute && ORR.isSavedRoute(url)) return loadSaved(url, firstLoad);
  }
  // The pages this extension rebuilds (everything else stays new Reddit).
  function isRebuiltRoute(url) {
    return !!(ORR.isListingRoute(url) || ORR.isCommentsRoute(url) || ORR.isUserRoute(url) || ORR.isSearchRoute(url) ||
      (ORR.isWikiRoute && ORR.isWikiRoute(url)) || (ORR.isMessageRoute && ORR.isMessageRoute(url)) ||
      (ORR.isReadRoute && ORR.isReadRoute(url)) || (ORR.isSavedRoute && ORR.isSavedRoute(url)));
  }

  // ---- the "read" page ----
  // The threads you opened in the last READ_DAYS days (threadVisits: when, and how many comments
  // they had then) whose comment count has grown since, most recently read first, from every
  // subreddit. Only Reddit knows today's counts: logged in, /api/info gives 100 threads a
  // request; logged out that's refused, so each thread's own page is read, only as far as the
  // post (fetchPostOnly, ~60 KB), one at a time and paced (READ_GAP), waiting out Reddit's
  // per-minute limit rather than using it up. The rows come in as the checks do. Answers are
  // kept READ_CHECK_TTL (readChecks), so coming Back from a thread doesn't ask again; and a
  // thread read since then drops off, since its record now holds the new count.
  // Logged out, the checks come READ_BATCH at a time ("check N more" for the next ones), and a
  // batch stops early rather than run Reddit's minute low (sideLow): with a hundred threads or
  // more, checking them all in one go spent the minute again and again, and the threads you
  // opened meanwhile waited for it too (issue #43). Esc or "stop" ends a batch at once.
  const readChecks = new Map(); // t3 → { d: the post's data (null: deleted, removed or private), at }
  const READ_CHECK_TTL = 30 * 60000;
  const READ_GAP = 900; // ms between logged-out checks (~1 a second, like infinite scroll's pages)
  const READ_BATCH = 20; // logged-out threads checked per batch (each one request; two for a record without p)
  let readRun = 0; // the running batch's generation: a new page, batch or a stop ends the old one
  let readAbort = null; // aborts the running batch's request in flight (stopReadChecks)
  // sub: only that subreddit's (from the record's p; a record from before p says no subreddit)
  function readCandidates(sub) {
    const since = Math.floor(Date.now() / 1000) - READ_DAYS * 86400;
    const key = sub ? sub.toLowerCase() + "/" : "";
    return Object.entries(dataCache.threadVisits || {})
      .filter(([k, r]) => /^t3_[a-z0-9]+$/i.test(k) && r && typeof r === "object" && r.t >= since && r.c != null &&
        (!key || (typeof r.p === "string" && r.p.toLowerCase().startsWith(key))))
      .sort((a, b) => b[1].t - a[1].t)
      .map(([t3, rec]) => ({ t3, rec }));
  }
  function freshCheck(t3) {
    const h = readChecks.get(t3);
    return h && Date.now() - h.at < READ_CHECK_TTL ? h : null;
  }
  // Logged in: today's data for up to 100 threads in one request (missing from the answer: gone)
  async function checkThreadsApi(t3s) {
    const res = await redditFetch(location.origin + "/api/info.json?raw_json=1&id=" + t3s.join(","));
    if (!res.ok) { const e = new Error("HTTP " + res.status); e.status = res.status; e.retryAfter = retryAfterOf(res); throw e; }
    const j = await res.json();
    const got = new Map((((j && j.data) || {}).children || []).filter((c) => c.kind === "t3" && c.data).map((c) => [c.data.name, c.data]));
    t3s.forEach((t3) => readChecks.set(t3, { d: got.get(t3) || null, at: Date.now() }));
  }
  // Logged out: one thread's post from its page. "ok" (answered: readChecks has it), "limited"
  // (Reddit said too many requests: the batch stops, nothing waits) or "failed".
  async function checkThreadPage(t3, rec, alive, signal) {
    for (let attempt = 1; ; attempt++) {
      try {
        const d = await fetchPostOnly(threadPathOf(t3, rec), false, signal);
        if (!d) return "failed"; // (no post on the page: an age gate, say, or new markup)
        readChecks.set(t3, { d, at: Date.now() });
        return "ok";
      } catch (e) {
        if (e.status === 404 || e.status === 403) { readChecks.set(t3, { d: null, at: Date.now() }); return "ok"; }
        if (e.status === 429) return "limited";
        if (!isTransient(e.status) || attempt >= 2 || !alive()) return "failed";
        await sleep(backoffMs(attempt, e.retryAfter));
        if (!alive()) return "failed";
      }
    }
  }
  async function loadRead(url, firstLoad) {
    const route = ORR.isReadRoute(url) || {};
    hideGuard();
    try { await fetchMe(); } catch (e) { /* logged out */ }
    await ensureCss();
    active = true; // before replaceBody(): see loadListing's comment on why
    try {
      replaceBody(buildReadPage({ me: meCached, sub: route.sub }), route.sub ? "read threads in r/" + route.sub + " — old reddit" : "read threads — old reddit");
    } catch (e) {
      fallBack("couldn't build the read page — " + String((e && e.message) || e).slice(0, 80));
      unhideGuard();
      return;
    }
    unhideGuard();
    patchHeader();
    runReadChecks(route.sub);
  }
  // What "lately" covers: READ_DAYS days, unless less is remembered — at most THREAD_VISITS_CAP
  // threads (the oldest are forgotten first), and logged out, only this browser session's,
  // unless they're kept (keepReadOn). { text: for the sentence, why: the box's hover text }
  function readSpan() {
    const now = Math.floor(Date.now() / 1000);
    const times = Object.values(dataCache.threadVisits || {}).map((r) => (typeof r === "number" ? r : r && r.t) || 0).filter(Boolean);
    const oldest = times.length ? Math.min(...times) : 0;
    const capped = times.length >= THREAD_VISITS_CAP && oldest > now - READ_DAYS * 86400;
    const secs = now - oldest;
    const ago = secs < 48 * 3600 ? Math.max(1, Math.round(secs / 3600)) + " hours" : (secs / 86400).toFixed(1).replace(/\.0$/, "") + " days";
    const sessionOnly = !myName() && !keepReadOn;
    const why = [];
    if (capped) why.push("The add-on remembers the last " + THREAD_VISITS_CAP + " threads you opened and forgets older ones, so this covers the last " + ago + ", not " + READ_DAYS + " days.");
    if (sessionOnly) why.push("Logged out, read threads are kept only until the browser closes, unless \"Keep read threads and subreddit visits while logged out\" is on in Options.");
    const text = sessionOnly ? "in this browser session" + (capped ? " (the last " + ago + ")" : "")
      : capped ? "in the last " + ago : "in the last " + READ_DAYS + " days";
    return { text, why: why.join(" ") };
  }
  // the box at the bottom (readStat: this page's list and counts; untrackThread changes them too).
  // s.halt says why a batch ended before the list did: "batch" (its READ_BATCH were checked),
  // "limit" (Reddit's minute ran low) or "stopped" (Esc / "stop").
  let readStat = null;
  let readResetTimer = 0;
  function renderReadStatus() {
    const box = document.querySelector(".orr-read-status");
    const s = readStat;
    if (!box || !s) return;
    const threads = (k) => k + (k === 1 ? " thread" : " threads");
    // what's being checked, in the header beside "read threads" (its hover: why it may be less than READ_DAYS days)
    const count = document.querySelector(".orr-read-count");
    if (count) {
      count.textContent = s.saved ? threads(s.n) + " saved in this browser" : threads(s.n) + (s.sub ? " read here " : " read ") + s.span.text;
      count.title = s.saved ? "Kept until you unsave them; Options' \"Export\" includes them." : s.span.why;
      if (s.sub) { // (and every subreddit's)
        const all = document.createElement("a");
        all.href = "/read/";
        all.textContent = "all subreddits";
        all.title = "Threads you read lately in every subreddit that have new comments";
        count.append(" · ", all);
      }
    }
    // the box: just the counts, as they change
    const counts = () => s.checked + " of " + s.n + " checked · " + s.shown + " with new comments" +
      (s.gone ? " · " + s.gone + " deleted or private" : "") + (s.failed ? " · " + s.failed + " couldn't be checked" : "");
    const left = s.list.length - s.pos; // (not checked yet)
    let t, act = null;
    if (!s.n) t = s.saved ? "Nothing saved yet: \"save\" under a post keeps it here, until you unsave it."
      : s.untracked ? "No more threads to follow." : "You haven't opened any threads " + (s.sub ? "here " : "") + s.span.text + ".";
    else if (s.running) {
      t = "Checking… " + counts();
      if (!s.api) act = ["orr-read-stop", "stop", "Stop checking (Esc)"];
    } else if (!left) {
      t = "All " + s.n + " checked · " + s.shown + " with new comments" +
        (s.gone ? " · " + s.gone + " deleted or private" : "") + (s.failed ? " · " + s.failed + " couldn't be checked" : "");
    } else {
      t = counts();
      // While Reddit's allowance is low (whatever stopped the batch: browsing since may have spent
      // it too), "check more" would only stop again at once: count down to when it's renewed
      // instead, every second, and offer it then. (Reddit's window isn't always a minute: its
      // x-ratelimit-reset has said 3 minutes and more.)
      clearTimeout(readResetTimer);
      const sec = !s.api && sideLow("site") ? Math.ceil((rlState.site.resetAt - nowMsNow()) / 1000) : 0;
      if (sec > 0) {
        const wait = sec < 60 ? sec + " s" : Math.floor(sec / 60) + ":" + String(sec % 60).padStart(2, "0") + " min";
        t += ". Paused so that Reddit's rate limit is not exceeded: more in " + wait;
        readResetTimer = setTimeout(renderReadStatus, 1000);
      } else {
        if (s.halt === "stopped") t += " · stopped";
        const k = Math.min(READ_BATCH, left);
        if (!s.saved) act = ["orr-read-more", "check " + k + " more", "Check the next " + threads(k) + " (most recently read first)"];
        else if (s.checked) act = ["orr-read-more", "check " + k + " more", "Ask Reddit about the next " + threads(k) + " (the latest saved first)"];
        else {
          // (nothing asked yet: what's known is older — "new comments" is a count seen before)
          const old = document.querySelectorAll(".orr-saved-page #siteTable > .thing.orr-has-new[data-orr-stale]").length;
          t = "Not checked lately" + (old ? " · " + threads(old) + " had new comments when last seen" : "");
          act = ["orr-read-more", "check for new comments", "Ask Reddit about " + (left > k ? "the first " + threads(k) + " (the latest saved first)" : "each of them")];
        }
      }
    }
    box.textContent = t;
    if (act) {
      const a = document.createElement("a");
      a.href = "#";
      a.className = act[0];
      a.textContent = act[1];
      a.title = act[2];
      box.append(" ", a);
    }
    box.classList.toggle("orr-busy", !!s.running);
  }
  // Esc or "stop": end the running batch now, its request in flight too. (true: there was one)
  function stopReadChecks() {
    const s = readStat;
    if (!s || !s.running || s.api || !document.querySelector(".orr-read-status")) return false;
    readRun++;
    if (readAbort) readAbort.abort();
    s.running = false;
    s.halt = "stopped";
    renderReadStatus();
    return true;
  }
  // "untrack" on a row: stop following that thread's new comments — its read record goes, so
  // it's off this page (and its "N new" off listings) until you open it again
  function untrackThread(el) {
    const thing = thingOf(el);
    const t3 = thing && thing.getAttribute("data-fullname");
    if (!t3) return;
    putRecord("threadVisits", t3);
    readChecks.delete(t3);
    thing.remove();
    if (readStat) {
      readStat.n--;
      readStat.shown--;
      readStat.checked--;
      readStat.untracked++;
      renderReadStatus();
    }
  }
  // A subreddit's read page, logged out: its own listing carries today's comment counts, ~25 posts
  // at a time, for about what one thread's page costs. Most threads you read there came from its
  // first "hot" page, so that's looked at before asking thread by thread: free when it's still
  // cached (the listing you came from), else one request for the posts and one for the page
  // with its stickies (their times are kept after that: fillStickies). Threads found there count
  // as answered (readChecks) and move up the list, to show at once; the rest are asked as usual.
  // ("new" was tried too: on a big subreddit its first pages held none of a day's threads.)
  // Not for one or two threads.
  async function scanSubListings(s, alive) {
    const want = new Set(s.list.slice(s.pos).filter((x) => !freshCheck(x.t3)).map((x) => x.t3));
    if (want.size < 3 || sideLow("site")) return;
    const route = ORR.isListingRoute("/r/" + s.sub + "/");
    if (!route) return;
    let json = null;
    try { json = await fetchListingHtml(route, { after: null, before: null, count: null, t: null, days: null, hours: null }); }
    catch (e) { return; } // (the threads' own pages, then)
    if (!alive()) return;
    (((json && json.data) || {}).children || []).forEach((c) => {
      const d = c && c.data;
      if (d && want.has(d.name)) readChecks.set(d.name, { d, at: Date.now() });
    });
    const rest = s.list.slice(s.pos);
    rest.sort((x, y) => (freshCheck(x.t3) ? 0 : 1) - (freshCheck(y.t3) ? 0 : 1));
    s.list = s.list.slice(0, s.pos).concat(rest);
  }
  // A page's start: everything answered lately shows at once; a first batch is asked only if
  // nothing was (coming Back from a thread shouldn't start one by itself: "check N more" does).
  function runReadChecks(sub) {
    // What was answered lately first, so all of it shows at once — a thread read since (now at the
    // top, never checked) would otherwise stop the page before it — then the rest, most recently
    // read first, for "check N more".
    const list = readCandidates(sub);
    list.sort((a, b) => (freshCheck(a.t3) ? 0 : 1) - (freshCheck(b.t3) ? 0 : 1));
    const s = readStat = { list, pos: 0, n: list.length, checked: 0, shown: 0, gone: 0, failed: 0, untracked: 0,
      running: false, halt: "", api: false, span: readSpan(), sub: sub || "", scanned: false };
    if (!s.n) { renderReadStatus(); return; }
    // (a subreddit's: its first batch at once, as you open it — a handful of threads, mostly in its
    // own listings: see scanSubListings; every subreddit's: only if nothing was answered lately)
    readBatch(sub || !list.some((x) => freshCheck(x.t3)) ? READ_BATCH : 0);
  }
  // Go on down the list: answered threads show as they come; at most `budget` threads are asked
  // about (logged out), then it stops, saying why (s.halt).
  async function readBatch(budget) {
    const s = readStat;
    const table = document.getElementById("siteTable");
    if (!s || s.running || !table) return;
    const gen = ++readRun;
    const ctl = typeof AbortController === "function" ? new AbortController() : null;
    readAbort = ctl;
    const alive = () => readRun === gen && table.isConnected;
    s.running = true;
    s.halt = "";
    renderReadStatus();
    const show = ({ t3, rec }) => {
      const h = freshCheck(t3); // (an older answer when this check failed: counted as not checked)
      s.checked++;
      if (!h) { s.failed++; return; }
      if (s.saved) { // (the saved page: every row is there already — bring its count up to date)
        if (h.d) noteSavedCount(t3, h.d.num_comments || 0);
        paintSavedRow(t3);
        const r = savedRecOf(t3);
        if (!h.d) s.gone++;
        else if (r && (h.d.num_comments || 0) > (r.c || 0)) s.shown++;
        return;
      }
      if (!h.d) { s.gone++; return; }
      if ((h.d.num_comments || 0) <= rec.c) return;
      s.shown++;
      // (parsed apart, then put in: the row's HTML isn't written into the page as a string)
      table.append(...Array.from(parseInert(buildItem(h.d, { rank: s.shown, odd: s.shown % 2 === 1, showSub: true, expandoButton: true })).body.childNodes));
      const ul = table.querySelector(":scope > [id='thing_" + t3 + "'] .entry .flat-list.buttons");
      if (ul) ul.insertAdjacentHTML("beforeend", `<li><a href="#" class="orr-untrack" title="Stop following this thread's new comments (until you open it again)">untrack</a></li>`);
      enhanceNewItems(table);
    };
    // logged in: everything not checked lately, 100 a request — no batches (refused → the logged-out way)
    s.api = !s.saved && !!myName() && !noJson();
    if (s.api) {
      const todo = s.list.slice(s.pos).filter((x) => !freshCheck(x.t3)).map((x) => x.t3);
      for (let i = 0; i < todo.length && alive(); i += 100) {
        try { await checkThreadsApi(todo.slice(i, i + 100)); } catch (e) { s.api = false; break; }
      }
      if (!alive()) return;
    }
    if (s.sub && !s.api && !s.scanned) { // (a subreddit's: its own listings first)
      s.scanned = true;
      await scanSubListings(s, alive);
      if (!alive()) return;
    }
    let asked = 0;
    const paths = {}; // t3 → p, for the records checked at their short address (written at the end)
    try {
      while (s.pos < s.list.length) {
        const x = s.list[s.pos];
        if (s.saved && !savedRecOf(x.t3)) { s.pos++; continue; } // (unsaved since the page opened: left out of the counts)
        const ask = !s.api && !freshCheck(x.t3);
        if (ask) {
          if (asked >= budget) { s.halt = "batch"; break; }
          if (sideLow("site")) { s.halt = "limit"; break; } // (the rest of the minute is for you)
          asked++;
          const r = await checkThreadPage(x.t3, x.rec, alive, ctl && ctl.signal);
          const h = r === "ok" && !x.rec.p && readChecks.get(x.t3);
          const p = h && h.d && threadPathKey(x.t3, h.d.permalink);
          if (p) paths[x.t3] = p;
          if (!alive()) return; // (stopped, or left the page: this thread is asked again next time)
          if (r === "limited") { s.halt = "limit"; break; }
        }
        show(x);
        s.pos++;
        renderReadStatus();
        if (ask && s.pos < s.list.length) {
          await sleep(READ_GAP); // (paced: the next may be another request)
          if (!alive()) return;
        }
      }
    } finally {
      addThreadPaths(paths); // (one write for the batch, however it ended)
    }
    if (readAbort === ctl) readAbort = null;
    s.running = false;
    renderReadStatus();
  }

  // ---- the "saved" page (logged out) ----
  // The posts you saved (savedPosts), the latest saved first, from what was noted: listing them
  // asks Reddit nothing. Each row compares its latest known comment count (n) with the one when
  // you last read it (c): "N new" when the count was asked for lately (readChecks, within
  // READ_CHECK_TTL), else just "new comments" (an older count; it may have grown since). Asking
  // is up to you: "check for new comments" in the box goes down the list READ_BATCH at a time,
  // like the "read" page (the same box, pacing, stop and Esc: readStat.saved), and a peek at a
  // row asks for that one. Logged in, your saves are Reddit's: this page sends you to its tab.
  function savedList() {
    return Object.entries(dataCache.savedPosts || {})
      .filter(([k, r]) => /^t3_[a-z0-9]+$/i.test(k) && r && typeof r === "object")
      .sort((a, b) => (b[1].at || 0) - (a[1].at || 0))
      .map(([t3, rec]) => ({ t3, rec }));
  }
  function savedPostData(t3, rec) {
    const h = freshCheck(t3);
    if (h && h.d) return Object.assign({}, h.d, { saved: true });
    // (the record may come from an imported file: only web addresses, never e.g. javascript:)
    const permalink = /^\/(?!\/)/.test(rec.permalink || "") ? rec.permalink : "/comments/" + t3.slice(3) + "/";
    return {
      name: t3, id: t3.slice(3), title: rec.title || "(untitled)", permalink,
      url: /^(https?:\/\/|\/(?!\/))/i.test(rec.url || "") ? rec.url : permalink, subreddit: rec.sr || "", author: rec.author || "[deleted]", created_utc: rec.created || 0,
      num_comments: rec.n != null ? rec.n : rec.c || 0, domain: rec.domain || "", is_self: /^self\./i.test(rec.domain || ""),
      over_18: !!rec.nsfw, link_flair_text: rec.flair || "", hide_score: true, score: 0, saved: true,
    };
  }
  // A row on the saved page, brought up to date with what's known of its post now.
  function paintSavedRow(t3) {
    const row = document.getElementById("thing_" + t3);
    const rec = savedRecOf(t3);
    if (!row || !rec || !row.closest(".orr-saved-page")) return;
    const h = freshCheck(t3);
    const cur = h && h.d ? h.d.num_comments || 0 : rec.n != null ? rec.n : rec.c || 0;
    row.setAttribute("data-orr-seen", rec.c || 0);
    row.setAttribute("data-comments", cur);
    const a = row.querySelector(":scope > .entry a.comments");
    if (a) a.textContent = cur === 1 ? "1 comment" : cur + " comments";
    row.toggleAttribute("data-orr-stale", !(h && h.d));
    row.classList.toggle("orr-saved-gone", !!(h && !h.d));
    if (h && !h.d) row.title = "Deleted, removed or private (Reddit has no post here any more)";
    markThreadNew(row); // (this one: the page may list hundreds)
  }
  // A post's data asked for anyway (a peek): kept as a check's answer, and a saved one's count noted.
  function noteCheckedPost(d) {
    readChecks.set(d.name, { d, at: Date.now() });
    noteSavedCount(d.name, d.num_comments || 0);
    paintSavedRow(d.name);
  }
  async function loadSaved(url, firstLoad) {
    hideGuard();
    try { await fetchMe(); } catch (e) { /* logged out */ }
    const name = myName();
    if (name) { location.replace("/user/" + encodeURIComponent(name) + "/saved/"); return; } // (Reddit keeps your saves)
    await ensureCss();
    active = true; // before replaceBody(): see loadListing's comment on why
    const list = savedList();
    try {
      replaceBody(buildSavedPage({ me: meCached, items: list.map((x) => savedPostData(x.t3, x.rec)) }), "saved — old reddit");
    } catch (e) {
      fallBack("couldn't build the saved page — " + String((e && e.message) || e).slice(0, 80));
      unhideGuard();
      return;
    }
    unhideGuard();
    patchHeader();
    const table = document.getElementById("siteTable");
    list.forEach((x) => paintSavedRow(x.t3));
    if (table) enhanceNewItems(table);
    // (checked first: what was answered lately; then the rest, the latest saved first)
    const order = list.slice().sort((a, b) => (freshCheck(a.t3) ? 0 : 1) - (freshCheck(b.t3) ? 0 : 1));
    readStat = { list: order, pos: 0, n: order.length, checked: 0, shown: 0, gone: 0, failed: 0, untracked: 0,
      running: false, halt: "", api: false, saved: true, span: null };
    readBatch(0); // (counts what's known; asks nothing)
  }

  async function loadWiki(url, firstLoad) {
    const route = ORR.isWikiRoute(url);
    if (!route) return;
    hideGuard();
    let watchdog = null;
    if (firstLoad) watchdog = setTimeout(() => { if (!active) unhideGuard(); }, 8000);
    let json;
    try {
      const base = route.sub ? "/r/" + route.sub + "/wiki/" + route.page : "/wiki/" + route.page;
      // Logged out the .json is refused: Reddit's own page for the wiki has it (wikiFromHtml).
      // Also when the old site's minute is spent (429) or it hiccups.
      const fromPage = async () => {
        const w = wikiFromHtml(await fetchHtmlDoc(base.replace(/\/+$/, "") + "/"));
        if (!w) { const e = new Error("no wiki on Reddit's page"); e.status = 404; throw e; } // (missing, private: Reddit's page says so)
        return w;
      };
      if (noJson()) json = await fromPage();
      else {
        const res = await redditFetch(location.origin + base + ".json?raw_json=1").catch(() => null);
        if (isJsonBlock(res)) { jsonBlocked = true; json = await fromPage(); }
        else if (!res || isTransient(res.status)) json = await fromPage();
        else {
          if (!res.ok) { const e = new Error("HTTP " + res.status); e.status = res.status; throw e; }
          json = await res.json();
        }
      }
    } catch (err) {
      if (watchdog) clearTimeout(watchdog);
      if (shownKey !== url.pathname + url.search) return; // (another page was asked for meanwhile)
      if (firstLoad) fallBack("couldn't load the wiki page", err); else failNav(url, err.status || 0);
      return;
    }
    if (watchdog) clearTimeout(watchdog);
    if (shownKey !== url.pathname + url.search) return; // another page was asked for meanwhile: it shows, not this one
    await ensureCss();
    active = true; // before replaceBody(): see loadListing's comment on why
    const restoring = pendingScrollRestore != null; // (Back/Forward: where you were wins)
    replaceBody(buildWikiPage(route, json, { me: meCached }), (route.sub ? "r/" + route.sub : "reddit") + " wiki — old reddit");
    unhideGuard();
    patchHeader();
    if (route.sub) loadSidebar({ scope: "sub", sub: route.sub });
    // an address with a heading in it (#wiki_…): the browser looked for it before the page was here
    const t = !restoring && location.hash && hashTarget(location.hash);
    if (t) setTimeout(() => t.scrollIntoView(), 0);
  }
  // The element a #… in the address names, on the page's own content only (never our header or
  // sidebar), or null.
  function hashTarget(hash) {
    let id = "";
    try { id = decodeURIComponent(String(hash || "").replace(/^#/, "")); } catch (e) { return null; }
    const el = id && id !== "orr-native" ? document.getElementById(id) : null;
    return el && el.closest(".content") ? el : null;
  }

  // Expand a "load more comments" stub via the morechildren API, re-nesting the
  // returned comments under their parent by parent_id. Best-effort (experimental).
  const moreTimers = new Set(); // pending comment-retry timers, cleared on navigation

  async function handleMore(el, auto, search) {
    // Never load into a collapsed thread. The stub is hidden inside a collapsed
    // subtree, so a load here can only come from a stale retry timer or another
    // programmatic/keyboard path — and would graft comments into a subtree the
    // user has deliberately hidden. Top-level "load more comments" has no
    // collapsed comment ancestor, so the scroll auto-loader is unaffected.
    // Exception: the new-comment search may load inside branches the extension
    // folded only because they were read (searchable()); never a user's collapse.
    if (el.closest(".thing.comment.collapsed") && !(search && searchable(el))) return;
    delete el.dataset.orrPaused; // (clicked while held back: see pauseMore)
    if (el.hasAttribute("data-partial")) return loadMorePartial(el, auto, search);
    const linkId = el.getAttribute("data-link");
    const childrenCsv = el.getAttribute("data-children");
    if (!childrenCsv) {
      return continueThread(el); // "continue this thread" → load the subtree inline
    }
    if (el.dataset.orrLoading) return;
    el.dataset.orrLoading = "1";
    const allIds = childrenCsv.split(",").filter(Boolean);
    const batch = allIds.slice(0, 100); // morechildren takes up to ~100 ids per call
    const rest = allIds.slice(100);
    const left = parseInt(el.getAttribute("data-count") || String(allIds.length), 10) || allIds.length;
    if (!el.dataset.orrLabel) el.dataset.orrLabel = el.textContent;
    el.textContent = "loading more comments… (" + left + (left === 1 ? " reply" : " replies") + " left)";
    let status = 0, retryAfter = 0, things = heldMore.get(el) || null; // (fetched before, held: see holdMore)
    if (!things) try {
      const q = new URLSearchParams({
        api_type: "json", link_id: linkId, children: batch.join(","), raw_json: "1", limit_children: "false",
      });
      const res = await redditFetch(location.origin + "/api/morechildren.json?" + q.toString());
      status = res.status;
      retryAfter = retryAfterOf(res);
      if (res.ok) {
        const j = await res.json();
        const errs = (j && j.json && j.json.errors) || [];
        // morechildren sometimes returns 200 with a RATELIMIT error body.
        if (errs.some((x) => Array.isArray(x) && /RATELIMIT/i.test(String(x[0])))) { status = 429; noteRateLimit(retryAfter, "api"); }
        else things = (j && j.json && j.json.data && j.json.data.things) || [];
      }
    } catch (e) {
      status = 0; // network error → treat as transient
    }
    if (things) {
      el.dataset.orrAttempt = "";
      if (holdsLate(el, auto) && holdMore(el, things)) return;
      heldMore.delete(el);
      insertMoreThings(el, things, linkId, rest);
      return;
    }
    if (isTransient(status) && !search) {
      scheduleMoreRetry(el, auto, retryAfter, status);
    } else if (status === 429) { // a search load backs off instead of retrying on its own
      el.textContent = "load more comments — rate-limited, click to retry";
      el.dataset.orrLoading = "";
      el.dataset.orrAttempt = "";
    } else {
      el.textContent = "load more comments — failed (" + status + "), click to retry";
      el.dataset.orrLoading = "";
      el.dataset.orrAttempt = "";
    }
  }

  // Logged-out fallback for a "load more comments" stub: POST the more-comments
  // partial new Reddit itself uses (with its cursor) and splice the returned
  // comments in where the stub sits — they're the stub's siblings, i.e. further
  // replies to its parent (or further top-level comments).
  async function loadMorePartial(el, auto, search) {
    const src = el.getAttribute("data-partial");
    if (el.dataset.orrLoading || !isPartialPath(src)) return;
    el.dataset.orrLoading = "1";
    const linkId = el.getAttribute("data-link");
    if (!el.dataset.orrLabel) el.dataset.orrLabel = el.textContent;
    el.textContent = "loading more comments…";
    let status = 0, retryAfter = 0, roots = heldMore.get(el) || null; // (fetched before, held: see holdMore)
    if (!roots) try {
      const body = new URLSearchParams();
      const cursor = el.getAttribute("data-cursor");
      if (cursor) body.set("cursor", cursor);
      // Not required today, but it's what new Reddit's own button sends (via PR #28).
      const csrf = (/(?:^|;\s*)csrf_token=([^;]*)/.exec(document.cookie || "") || [])[1];
      if (csrf) body.set("csrf_token", decodeURIComponent(csrf));
      const res = await redditFetch(location.origin + src, {
        method: "POST", credentials: "include",
        headers: { Accept: HTML_ACCEPT, "Content-Type": "application/x-www-form-urlencoded" },
        body: body.toString(),
      });
      status = res.status;
      retryAfter = retryAfterOf(res);
      if (res.ok) roots = commentsFromHtml(parseHtmlDoc(await res.text()), linkId);
    } catch (e) {
      status = 0; // network error → treat as transient
    }
    if (!el.isConnected) return; // navigated away
    if (roots) {
      el.dataset.orrAttempt = "";
      if (holdsLate(el, auto) && holdMore(el, roots)) return;
      heldMore.delete(el);
      const wrap = el.parentElement; // .morecomments
      const fresh = roots.filter((c) => c.kind !== "t1" || !document.getElementById("thing_" + c.data.name));
      const tmp = document.createElement("div");
      tmp.innerHTML = buildCommentTree(fresh, linkId, nowMsNow());
      const added = [];
      if (wrap && wrap.parentNode) {
        while (tmp.firstElementChild) { added.push(tmp.firstElementChild); wrap.parentNode.insertBefore(tmp.firstElementChild, wrap); }
        wrap.remove();
      }
      patchTags(document);
      inlineImages(document);
      enhanceComments(document);
      flagNewComments(document);
      foldLoadedComments(added);
      clampReadBodies();
      observeMores();
      return;
    }
    if (isTransient(status) && !search) {
      scheduleMoreRetry(el, auto, retryAfter, status);
    } else if (status === 429) { // a search load backs off instead of retrying on its own
      el.textContent = "load more comments — rate-limited, click to retry";
      el.dataset.orrLoading = "";
      el.dataset.orrAttempt = "";
    } else {
      el.textContent = "load more comments — failed (" + status + "), click to retry";
      el.dataset.orrLoading = "";
      el.dataset.orrAttempt = "";
    }
  }

  function scheduleMoreRetry(el, auto, retryAfterSec, status) {
    const attempt = (parseInt(el.dataset.orrAttempt || "0", 10) || 0) + 1;
    if (attempt > MAX_RETRY) {
      el.textContent = "⚠ rate-limited — click to retry loading comments";
      el.dataset.orrLoading = "";
      el.dataset.orrAttempt = "";
      return;
    }
    el.dataset.orrAttempt = String(attempt);
    el.dataset.orrLoading = "1"; // stay locked through the backoff
    // (All spent: Reddit can say up to 10 minutes, and asking before that only gets refused again.)
    const ms = backoffMs(attempt, retryAfterSec, status === 429 && rlState[moreSide(el)].spent ? 600000 : 0);
    let remain = Math.ceil(ms / 1000);
    const render = () => { el.textContent = "rate-limited — retrying in " + (remain > 90 ? Math.ceil(remain / 60) + " min" : remain + "s") + "… (try " + attempt + "/" + MAX_RETRY + ")"; };
    render();
    const iv = setInterval(() => { remain -= 1; if (remain <= 0) clearInterval(iv); else render(); }, 1000);
    moreTimers.add(iv);
    const to = setTimeout(() => {
      clearInterval(iv);
      moreTimers.delete(iv);
      moreTimers.delete(to);
      if (!el.isConnected) return; // navigated away
      el.dataset.orrLoading = "";
      if (auto && !infiniteCommentsOn) { // (switched off since: back to a link to click)
        el.textContent = el.dataset.orrLabel || "load more comments";
        el.dataset.orrAttempt = "";
        return;
      }
      handleMore(el, auto);
    }, ms);
    moreTimers.add(to);
  }

  function insertMoreThings(moreEl, things, linkId, rest) {
    const wrap = moreEl.parentElement; // .morecomments
    const added = [];
    for (const t of things) {
      let html = "";
      if (t.kind === "t1") html = buildComment(t.data, { linkId });
      else if (t.kind === "more") html = buildMore(t.data, linkId);
      else continue;
      const tmp = document.createElement("div");
      tmp.innerHTML = html;
      const node = tmp.firstElementChild;
      if (!node) continue;
      added.push(node);
      const parentId = t.data.parent_id;
      const parentThing = parentId ? document.getElementById("thing_" + parentId) : null;
      const child = parentThing ? parentThing.querySelector(":scope > .child") : null;
      if (child) child.appendChild(node);
      else if (wrap && wrap.parentNode) wrap.parentNode.insertBefore(node, wrap); // keep the stub at the bottom
    }
    if (rest && rest.length && wrap) {
      // more still to load: refresh the stub so the auto-loader continues.
      moreEl.setAttribute("data-children", rest.join(","));
      moreEl.setAttribute("data-count", String(rest.length));
      moreEl.textContent = "load more comments (" + rest.length + (rest.length === 1 ? " reply" : " replies") + ")";
      moreEl.dataset.orrLoading = "";
      moreEl.dataset.orrLabel = ""; // (it says fewer now)
      moreEl.removeAttribute("data-orr-observed");
    } else if (wrap) {
      wrap.remove(); // done — drop the stub
    }
    patchTags(document);
    inlineImages(document);
    enhanceComments(document);
    flagNewComments(document); // flag any newly-loaded comments created since your last visit
    foldLoadedComments(added); // fold newly-loaded all-read branches, like the first render did
    clampReadBodies(); // give newly-loaded read bodies the "click to expand" affordance
    observeMores(); // pick up new/continued "more" stubs
  }

  // ---- "n": find new comments in unloaded parts of a thread ----
  // A "load more" stub only says how many comments it holds, not when they were
  // written, so the only way to find new replies is to load it. When there's no
  // next new comment below, "n" loads the stubs below you top-down — including
  // those hidden inside a branch the extension folded as read, where replies to
  // a read thread land — a few per press, until a new comment turns up.
  //
  // May the search load here? Only if nothing above it is collapsed except by
  // read-folding — a thread you (or bot auto-collapse) collapsed stays as it is.
  function searchable(el) {
    for (let c = el.closest(".thing.comment.collapsed"); c; c = c.parentElement && c.parentElement.closest(".thing.comment.collapsed")) {
      if (!c.hasAttribute("data-orr-readfold")) return false;
    }
    return true;
  }
  // Every search load goes through this gate: one at a time, at least
  // SEARCH_GAP_MS apart (bursts of loads got 429s from Reddit).
  const SEARCH_GAP_MS = 1000;
  let lastSearchLoad = 0, searchGateChain = Promise.resolve();
  function searchGate() {
    searchGateChain = searchGateChain.then(async () => {
      const wait = lastSearchLoad + SEARCH_GAP_MS - nowMsNow();
      if (wait > 0) await sleep(wait);
      lastSearchLoad = nowMsNow();
    });
    return searchGateChain;
  }
  // One "n" press is one search: up to N_SEARCH_LOADS loads (stubs and folded
  // branches share the budget), each through the gate. It stops early on a new
  // comment, Esc, leaving the thread, or Reddit rate-limiting it.
  const N_SEARCH_LOADS = 10;
  const BRANCH_SEARCH_LOADS = 3; // per visit to a folded branch, so one deep branch can't eat the press
  let newSearch = null; // the running search: { area, used, rl, stopped, tried, spent }
  function searchOver(s) {
    return s.stopped || !s.area.isConnected || s.used >= N_SEARCH_LOADS || rlLast429 !== s.rl || !!s.limited;
  }
  // Reddit's allowance for the search's loads: low (its RL_RESERVE kept for your own clicks, as on
  // the read page), or a refusal still being waited out. → ms until it's renewed (0: go on).
  function nWaitMs(side) {
    const st = rlState[side], now = nowMsNow();
    if (st.left != null && now < st.resetAt) return sideLow(side) ? st.resetAt - now : 0; // (Reddit said how much is left, and until when)
    return st.last429 && st.last429 !== rlOver ? Math.max(0, st.last429 + 60000 - now) : 0; // (refused without saying: a minute, as before)
  }
  function nSide() { // the side the search's next load would use
    const c = searchCandidates()[0];
    const a = c && (c.matches("a.orr-more") ? c : c.querySelector("a.orr-more"));
    return a ? moreSide(a) : myName() ? "api" : "site";
  }
  // The search paused for Reddit's limit: count down to when it's renewed, every second, like the
  // read page (Esc closes it). Pressing n meanwhile shows it again.
  let nWaitTimer = 0;
  function nWaitToast(side) {
    clearTimeout(nWaitTimer);
    const area = document.querySelector(".commentarea");
    const tick = () => {
      nWaitTimer = 0;
      if (!area || !area.isConnected) return;
      const ms = nWaitMs(side);
      if (ms <= 0) { showToast("Reddit's rate limit is renewed: press n to keep searching for new comments."); return; }
      showToast("Paused so that Reddit's rate limit is not exceeded: press n to keep searching in " + waitText(Math.ceil(ms / 1000)));
      nWaitTimer = setTimeout(tick, 1000);
    };
    tick();
  }
  // One paced load; false once the search should stop.
  async function searchLoad(s, stub) {
    s.tried.add(stub);
    if (searchOver(s)) return false;
    await searchGate();
    if (searchOver(s) || !stub.isConnected) return false;
    if (nWaitMs(moreSide(stub)) > 0) { s.limited = moreSide(stub); return false; }
    s.used++;
    showToast("Loading more comments to find new ones… (" + s.used + "/" + N_SEARCH_LOADS + ") — Esc stops");
    try { await handleMore(stub, true, true); } catch (e) { /* a failed batch just counts */ }
    return !searchOver(s);
  }
  // Load the stubs inside a read-folded branch (and the ones those batches
  // bring), capped; if that turns up new comments, open the path to them.
  async function searchBranch(s, top) {
    if (!top.isConnected || top.dataset.orrSearching) return false;
    top.dataset.orrSearching = "1";
    top.classList.add("orr-searching");
    try {
      for (let i = 0; i < BRANCH_SEARCH_LOADS; i++) {
        const stub = Array.from(top.querySelectorAll("a.orr-more")).find((a) => !s.tried.has(a) && !a.dataset.orrLoading && searchable(a));
        if (!stub || !(await searchLoad(s, stub))) break;
        if (top.querySelector(".thing.comment.orr-new")) break;
      }
    } finally {
      delete top.dataset.orrSearching;
      top.classList.remove("orr-searching");
    }
    if (!top.isConnected || !top.querySelector(".thing.comment.orr-new")) return false; // nothing new: stays folded
    revealNew(top);
    return true;
  }
  // Unfold a read-folded branch along the path to its new comments, then fold
  // its read sub-branches again — the same shape the first render gives.
  function revealNew(top) {
    [top].concat(Array.from(top.querySelectorAll(".thing.comment[data-orr-readfold]"))).forEach((c) => {
      if (c.querySelector(".thing.comment.orr-new")) { c.removeAttribute("data-orr-readfold"); collapseThing(c, false); }
    });
    const child = top.querySelector(":scope > .child");
    if (child) foldReadSubtrees(childComments(child));
    clampReadBodies();
  }

  // The new comment "n" went to last. Near the end of the page the window can't take it to the
  // top, so it stayed "below" and every press went back to it, never loading more (2026-12-28).
  // While it's still on screen, it counts as passed, and so do the new comments before it (on
  // screen too, and "n" went past them): the next is one after it. (Not "while the window is at
  // the end": a search that loaded more but found nothing new makes the page longer, and they
  // counted again.) Scroll it off the screen, and the top of the window is the mark again.
  let nLast = null;
  function nPassed(t) {
    if (!nLast || !nLast.isConnected || nLast.offsetParent === null) return false;
    const top = nLast.getBoundingClientRect().top;
    if (top < -4 || top >= window.innerHeight) return false;
    return t === nLast || !!(nLast.compareDocumentPosition(t) & Node.DOCUMENT_POSITION_PRECEDING);
  }
  function newAhead(els) { return els.filter((t) => !nPassed(t)); }
  function jumpNew(els) {
    const t = jumpComment(1, els);
    if (t) nLast = t;
    return t;
  }
  function newBelow() {
    return newComments().some((t) => t.offsetParent !== null && t.getBoundingClientRect().top > 4 && !nPassed(t));
  }
  // Stubs and read-folded branches (that still hide stubs) at or below the top of
  // the window, in page order — or above it, with above = true.
  function searchCandidates(above) {
    const out = [];
    document.querySelectorAll(".commentarea a.orr-more, .commentarea .thing.comment[data-orr-readfold]").forEach((el) => {
      const isFold = el.classList.contains("comment");
      if (isFold && !el.querySelector("a.orr-more")) return;
      if (el.offsetParent === null) return; // hidden inside a fold: that fold is the candidate
      if (!searchable(el) || el.dataset.orrLoading || el.dataset.orrSearching) return;
      if ((el.getBoundingClientRect().top < -4) !== !!above) return;
      out.push(el);
    });
    return out;
  }
  function stopNewSearch() {
    if (nWaitTimer) { clearTimeout(nWaitTimer); nWaitTimer = 0; hideToast(); if (!newSearch) return true; }
    if (!newSearch) return false;
    newSearch.stopped = true;
    hideToast();
    return true;
  }
  async function nextNewComment() {
    const area = document.querySelector(".commentarea");
    if (!area) return;
    const els = newComments();
    if (newBelow() || !area.classList.contains("orr-visited-before")) {
      const ahead = newAhead(els);
      jumpNew(ahead.length ? ahead : els.slice(0, 1));
      return;
    }
    if (newSearch) return; // already searching
    const side = nSide();
    if (nWaitMs(side) > 0) { nWaitToast(side); return; } // (paused for Reddit's limit: how long, again)
    const s = (newSearch = { area, used: 0, rl: rlLast429, stopped: false, tried: new Set(), spent: new Set(), limited: null });
    showToast("Loading more comments to find new ones…");
    let found = false;
    try {
      while (!searchOver(s)) {
        // each stub and branch once, in page order; then back into branches that hid more
        const cands = searchCandidates().filter((c) => !s.spent.has(c));
        const cand = cands.find((c) => !s.tried.has(c)) || cands[0];
        if (!cand) break;
        const before = s.used;
        if (cand.classList.contains("orr-more")) { await searchLoad(s, cand); s.spent.add(cand); }
        else { s.tried.add(cand); await searchBranch(s, cand); if (s.used === before) s.spent.add(cand); }
        if (newBelow()) { found = true; break; }
      }
    } finally {
      if (newSearch === s) newSearch = null;
    }
    if (!area.isConnected) { hideToast(); return; } // left the thread
    if (s.stopped) return;
    if (found) { hideToast(); jumpNew(newAhead(newComments())); return; }
    if (s.limited || rlLast429 !== s.rl) { nWaitToast(s.limited || nSide()); return; }
    const more = searchCandidates().some((c) => !s.spent.has(c));
    showToast(more ? "No new comments in the next " + s.used + " loads — press n again to keep searching."
      : els.length ? "No more new comments below — back to the first one."
      : searchCandidates(true).length ? "No new comments below." : "No new comments in this thread.");
    // wraps to the first, like before: the first itself (at the end of the page the last ones are
    // still below the top, and jumpComment would pick one of them: n went back and forth between them)
    if (!more && els.length) jumpNew(els.slice(0, 1));
  }

  // Auto-load "load more comments" stubs when they scroll into view — unless "Infinite
  // scroll for comments" is off (issue #35): then every one waits for a click, as on old
  // reddit. (The "n" search and clicks load either way.)
  let infiniteCommentsOn = true;
  let commentMoreObserver = null;
  // …and the ones INSIDE a thread — more replies to a comment (issue #33). Old reddit shows
  // a thread's replies outright, but logged out Reddit's thread page sends little beyond the
  // top-level comments, so nearly every one ended in a "load more comments" to click. These
  // load by themselves, one at a time and ~1 s apart (a long thread has dozens: never a burst
  // of requests) — but only while they're BELOW the screen, ahead of you (issue #35): replies
  // put in there move nothing you can see. Loaded wherever you were reading, they pushed the
  // comments on screen down (by a screenful and more). One on screen or above it waits for a
  // click, or until it's below the screen again; replies that arrive after you scrolled to
  // their stub are held (holdMore) and go in then, or at once on a click. After Reddit
  // rate-limits us, the rest wait for a click; nothing loads into a collapsed thread (its
  // stubs have no box, and handleMore refuses).
  const AHEAD = "ahead"; // handleMore's `auto` for these
  const AHEAD_PX = 1200; // how far below the screen they load
  const heldMore = new WeakMap(); // stub → replies fetched for it, waiting to go in
  function belowScreen(el) {
    const r = el.getBoundingClientRect();
    return r.height > 0 && r.top >= window.innerHeight;
  }
  // Replies for a stub that's no longer below the screen: keep them, put the stub back.
  function holdMore(el, data) {
    if (belowScreen(el)) return false;
    heldMore.set(el, data);
    el.textContent = el.dataset.orrLabel || "load more comments";
    el.dataset.orrLoading = "";
    return true;
  }
  // whether replies arriving for a stub may be held rather than put in: an auto-load's, except
  // a first-screen load's while the comments are still hidden (primeFirstScreen)
  function holdsLate(el, auto) {
    return auto === AHEAD || (auto === PRIME && !el.closest(".orr-priming"));
  }
  // …and the ones on the screen where a thread opens (issue #33 again, 2026-11-27). Those
  // never loaded by themselves — read down from there and they're never below the screen —
  // so a text post's thread opened just as before: every top comment ending in "load more
  // comments". Their replies are fetched together as the thread opens, with the comment tree
  // hidden (the post shows at once), and put in before it shows, so nothing you can see moves
  // (#35). The comments wait PRIME_WAIT at most; replies that come later are held (holdMore).
  const PRIME = "prime"; // handleMore's `auto` for these
  const PRIME_WAIT = 2000; // ms the comments may wait for them
  const PRIME_MAX = 12; // requests at most (in rounds: replies put in can bring more stubs onto the screen)
  // An automatic "load more" whose side's minute is nearly spent waits for a click instead (see
  // RL_RESERVE): logged in, each is an old-site request (morechildren), as are the pages. A
  // stub from new Reddit's HTML (data-partial) is a new-site one.
  // (the thread's own next comments may use more of it than replies to one: each is a whole
  // batch, and without them the thread ends early.)
  function moreSide(a) { return a.hasAttribute("data-partial") ? "site" : "api"; }
  function autoHeld(a) {
    const side = moreSide(a);
    return sideLeft(side) < (a.closest(".child") ? RL_RESERVE[side] : RL_RESERVE[side] * 0.4);
  }
  // what an automatic load may still spend of that side's minute (Infinity: not known yet)
  function autoSpare(a) { return Math.max(0, Math.floor(sideLeft(moreSide(a)) - RL_RESERVE[moreSide(a)])); }
  // y: the top of the screen the thread opens at (afterRender's restore on Back; else scrollY)
  async function primeFirstScreen(y) {
    const area = document.querySelector(".commentarea");
    const tree = area && area.querySelector(":scope > .nestedlisting");
    if (!tree || !infiniteCommentsOn || rateLimitedLately()) return;
    const top = y == null ? window.scrollY : y;
    const bottom = top + window.innerHeight;
    const tried = new Set();
    const onScreen = () => Array.from(tree.querySelectorAll(".child a.orr-more[data-partial], .child a.orr-more[data-children]"))
      .filter((a) => {
        if (tried.has(a) || a.dataset.orrLoading || a.dataset.orrNoAuto || autoHeld(a)) return false;
        const r = a.getBoundingClientRect();
        const at = r.top + window.scrollY;
        return r.height > 0 && at >= top && at < bottom;
      });
    let stubs = onScreen(); // (measured before the page shows: the guard hides it, laid out)
    if (!stubs.length) return;
    const deadline = nowMsNow() + PRIME_WAIT;
    let left = PRIME_MAX;
    area.classList.add("orr-priming");
    try {
      while (stubs.length && left > 0 && nowMsNow() < deadline && !rateLimitedLately()) {
        stubs = stubs.slice(0, Math.min(left, autoSpare(stubs[0])));
        if (!stubs.length) break;
        left -= stubs.length;
        stubs.forEach((a) => tried.add(a));
        const all = Promise.all(stubs.map((a) => Promise.resolve(handleMore(a, PRIME)).catch(() => {})));
        await Promise.race([all, sleep(Math.max(0, deadline - nowMsNow()))]);
        if (!tree.isConnected) return; // left the thread
        stubs = onScreen();
      }
    } finally {
      area.classList.remove("orr-priming");
      kickReplyMores(); // now the ones below the screen, one at a time
    }
  }
  let replyMoreRun = 0; // the running loader's generation (0: none); teardownMores ends it
  let replyMoreGen = 0;
  let replyMoreKick = 0; // a scroll's pending check
  function rateLimitedLately() { return !!rlLast429 && rlLast429 !== rlOver && nowMsNow() - rlLast429 < RL_DECAY; }
  // Loading held back by Reddit's limit goes on by itself once that's over (2026-12-28: a big
  // r/AskReddit thread stopped partway for good. Logged out Reddit allows some 130 loads in 10
  // minutes, which reading down one uses up; the link at the end of the comments was already on
  // screen by then, so nothing set it off again).
  let moreResume = 0, moreResumeAt = 0;
  function resumeMoresAt(at) {
    if (moreResume && moreResumeAt <= at) return; // (sooner already; what's still held then asks again)
    clearTimeout(moreResume);
    moreResumeAt = at;
    moreResume = setTimeout(() => {
      moreResume = 0;
      if (!active || !infiniteCommentsOn || !document.querySelector(".commentarea")) return;
      document.querySelectorAll("a.orr-more[data-orr-observed]").forEach((a) => {
        if (a.dataset.orrPaused) { delete a.dataset.orrPaused; a.textContent = a.dataset.orrLabel; }
        if (commentMoreObserver) { commentMoreObserver.unobserve(a); commentMoreObserver.observe(a); } // (says again whether it's on screen)
      });
      kickReplyMores();
    }, Math.max(0, at - nowMsNow()) + 500 + jitter());
  }
  // The link at the end of the comments, held back: say so, and until when. A click still loads.
  function pauseMore(a) {
    const at = rlState[moreSide(a)].resetAt;
    if (!a.dataset.orrLabel) a.dataset.orrLabel = a.textContent;
    a.dataset.orrPaused = "1";
    a.textContent = a.dataset.orrLabel + " — paused, Reddit limits how fast they load: goes on by itself by " +
      new Date(at + 60000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) + ", or click";
    resumeMoresAt(at);
  }
  // the stubs inside threads below the screen, within AHEAD_PX of it, nearest first
  function replyStubsAhead() {
    const h = window.innerHeight;
    return Array.from(document.querySelectorAll(".commentarea .child a.orr-more[data-partial], .commentarea .child a.orr-more[data-children]"))
      .filter((a) => !a.dataset.orrLoading && !a.dataset.orrNoAuto)
      .map((a) => ({ a, r: a.getBoundingClientRect() }))
      .filter((x) => x.r.height > 0 && x.r.top >= h && x.r.top < h + AHEAD_PX)
      .sort((x, y) => x.r.top - y.r.top)
      .map((x) => x.a);
  }
  async function runReplyMores() {
    if (replyMoreRun || !active || !infiniteCommentsOn) return;
    if (document.querySelector(".commentarea.orr-priming")) return; // (primeFirstScreen kicks it after)
    const gen = (replyMoreRun = ++replyMoreGen);
    try {
      while (replyMoreRun === gen && infiniteCommentsOn) {
        const el = replyStubsAhead()[0];
        if (!el) break;
        // after a 429, or its side's allowance nearly spent: left for a click, or till that's over
        if (rateLimitedLately()) { resumeMoresAt(rlLast429 + RL_DECAY); break; }
        if (autoHeld(el)) { resumeMoresAt(rlState[moreSide(el)].resetAt); break; }
        await handleMore(el, AHEAD);
        // didn't load and isn't retrying or held: a lasting failure — don't ask again by itself
        if (el.isConnected && !el.dataset.orrLoading && !heldMore.has(el)) el.dataset.orrNoAuto = "1";
        await sleep(MIN_GAP);
      }
    } finally {
      if (replyMoreRun === gen) replyMoreRun = 0;
    }
  }
  function kickReplyMores() {
    if (replyMoreKick) return;
    replyMoreKick = setTimeout(() => { replyMoreKick = 0; if (document.querySelector(".commentarea")) runReplyMores(); }, 250);
  }
  function observeMores() {
    if (typeof IntersectionObserver === "undefined" || !infiniteCommentsOn) return;
    if (!commentMoreObserver) {
      commentMoreObserver = new IntersectionObserver(
        (entries) => {
          for (const en of entries) {
            if (!en.isIntersecting || !infiniteCommentsOn || en.target.dataset.orrLoading) continue;
            if (autoHeld(en.target)) { pauseMore(en.target); continue; }
            commentMoreObserver.unobserve(en.target);
            handleMore(en.target, true);
          }
        },
        { rootMargin: "600px" }
      );
    }
    document.querySelectorAll("a.orr-more[data-children]:not([data-orr-observed]), a.orr-more[data-partial]:not([data-orr-observed])").forEach((a) => {
      if (a.closest(".child")) return; // (inside a thread: runReplyMores, by where it is)
      a.setAttribute("data-orr-observed", "1");
      commentMoreObserver.observe(a);
    });
    kickReplyMores();
  }
  // "Infinite scroll for comments" turned off on an open thread: stop loading by
  // themselves; what's already loading finishes. (observeMores starts them again.)
  function stopAutoMores() {
    if (commentMoreObserver) { commentMoreObserver.disconnect(); commentMoreObserver = null; }
    document.querySelectorAll("a.orr-more[data-orr-observed]").forEach((a) => {
      a.removeAttribute("data-orr-observed");
      if (a.dataset.orrPaused) { delete a.dataset.orrPaused; a.textContent = a.dataset.orrLabel; }
    });
    clearTimeout(moreResume);
    moreResume = 0;
    replyMoreRun = 0;
    if (replyMoreKick) { clearTimeout(replyMoreKick); replyMoreKick = 0; }
  }
  function teardownMores() {
    if (commentMoreObserver) {
      commentMoreObserver.disconnect();
      commentMoreObserver = null;
    }
    clearTimeout(moreResume);
    moreResume = 0;
    replyMoreRun = 0;
    if (replyMoreKick) { clearTimeout(replyMoreKick); replyMoreKick = 0; }
    moreTimers.forEach((id) => { clearTimeout(id); clearInterval(id); });
    moreTimers.clear();
  }

  // ---------- post "share" panel (old-reddit's inline sharing) ----------
  // Clicking "share" opens the same .post-sharing panel old reddit used: a
  // readonly, auto-selected Link input plus Facebook/Twitter/Tumblr popups. The
  // bundled 2019 stylesheet already styles .post-sharing (the social icons are
  // baked in as data-URIs), so mirroring the DOM gives an authentic panel.
  // Email / reddit-PM sharing is omitted — it needs a write-scoped token this
  // read-only extension doesn't have.
  const SHARE_NETS = [["facebook", "Facebook"], ["twitter", "Twitter"], ["tumblr", "Tumblr"]];
  function shareLinkFor(permalink, source) {
    const sep = permalink.indexOf("?") >= 0 ? "&" : "?";
    return location.origin + permalink + sep + "ref=share&ref_source=" + source;
  }
  function buildSharePanel(permalink) {
    const opts = SHARE_NETS.map(([name, label]) =>
      `<div class="post-sharing-option post-sharing-option-${name}" data-post-sharing-option="${name}" role="button" tabindex="0">` +
        `<div class="c-tooltip" role="tooltip"><div class="tooltip-arrow bottom"></div>` +
        `<div class="tooltip-inner">Share to ${label}</div></div></div>`
    ).join("");
    return (
      `<div class="post-sharing" style="display:block">` +
        `<a href="#" class="c-close c-hide-text" aria-label="close">close this window</a>` +
        `<div class="post-sharing-main post-sharing-form" style="display:block">` +
          `<div class="c-form-group"><div class="post-sharing-label">Share with:</div>` +
            `<div class="post-sharing-options">${opts}</div></div>` +
          `<div class="c-form-group"><div class="post-sharing-label">Link:</div>` +
            `<input class="post-sharing-link-input c-form-control" name="link" type="text" readonly ` +
              `value="${esc(shareLinkFor(permalink, "link"))}"></div>` +
        `</div>` +
      `</div>`
    );
  }
  function closeSharePanels() {
    document.querySelectorAll(".post-sharing").forEach((p) => p.remove());
  }
  function toggleSharePanel(shareBtn) {
    const thing = shareBtn.closest(".thing");
    const buttons = shareBtn.closest("ul.buttons") || (thing && thing.querySelector(".entry .buttons"));
    if (!buttons) return;
    const hadOwn = !!(thing && thing.querySelector(".post-sharing"));
    closeSharePanels(); // only one open at a time
    if (hadOwn) return; // clicking share again on the same post just closes it
    const permalink = shareBtn.getAttribute("href") || (thing && thing.querySelector(".entry a.comments") &&
      thing.querySelector(".entry a.comments").getAttribute("href"));
    if (!permalink) return;
    buttons.insertAdjacentHTML("afterend", buildSharePanel(permalink));
    const input = buttons.parentElement.querySelector(".post-sharing .post-sharing-link-input");
    if (input) { input.focus(); input.select(); }
  }
  function openShareIntent(optEl) {
    const thing = optEl.closest(".thing");
    const shareBtn = thing && thing.querySelector("a.post-sharing-button");
    const permalink = shareBtn && shareBtn.getAttribute("href");
    if (!permalink) return;
    const net = optEl.getAttribute("data-post-sharing-option");
    const titleEl = thing.querySelector(".entry a.title");
    const title = titleEl ? titleEl.textContent : "";
    const url = shareLinkFor(permalink, net);
    let intent = "";
    if (net === "facebook") intent = "https://www.facebook.com/sharer/sharer.php?u=" + encodeURIComponent(url);
    else if (net === "twitter") intent = "https://twitter.com/intent/tweet?url=" + encodeURIComponent(url) + "&text=" + encodeURIComponent(title) + "&via=reddit";
    else if (net === "tumblr") intent = "https://www.tumblr.com/widgets/share/tool?canonicalUrl=" + encodeURIComponent(url) + "&posttype=link&title=" + encodeURIComponent(title);
    else return;
    window.open(intent, net, "width=550,height=420,noopener");
  }

  // ---------- logged-in actions (issues #1, #11) ------------------------
  // Voting, save, hide, report, reply, edit, delete, join/leave and the inbox write
  // to Reddit's classic API the way old reddit's own JS did: same-origin POSTs with
  // your session cookie plus the modhash ("uh") from /api/me.json. Nothing is sent
  // unless you click (or press a shortcut for) the action.

  function myName() {
    const id = meIdentity(meCached);
    return id ? id.name : "";
  }
  function myModhash() {
    const d = meCached && (meCached.data || meCached);
    return (d && d.modhash) || "";
  }
  function refreshMe() {
    mePromise = null;
    return fetchMe();
  }
  function refreshHeader() {
    mePromise = null;
    patchHeader(); // re-renders the userbar (mail badge, karma) from a fresh me.json
  }
  function orrError(msg, code) {
    const e = new Error(msg);
    e.code = code || "";
    return e;
  }
  // POST a form to Reddit's API; resolves with the JSON (or {}), or throws an Error
  // whose message can be shown as is — Reddit's own text when it sends one.
  async function authedPost(path, params) {
    await fetchMe();
    if (!myName()) throw orrError("you need to log in to do that", "LOGIN");
    const once = () => {
      const mh = myModhash();
      const body = new URLSearchParams(params || {});
      body.set("uh", mh);
      return redditFetch(location.origin + path, {
        method: "POST", credentials: "include",
        headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded", "X-Modhash": mh },
        body: body.toString(),
      });
    };
    let res;
    try { res = await once(); } catch (e) { throw orrError("network error — try again", "NETWORK"); }
    if (res.status === 403) {
      // a stale modhash (or a session that ended): fetch a fresh one and try once more
      await refreshMe();
      if (!myName()) throw orrError("you've been logged out — log in again", "LOGIN");
      try { res = await once(); } catch (e) { throw orrError("network error — try again", "NETWORK"); }
    }
    if (res.status === 429) throw orrError("Reddit says you're doing that too much — wait a minute and try again", "RATELIMIT");
    if (res.status === 403) throw orrError("Reddit refused that (403 forbidden)", "HTTP403");
    if (!res.ok) throw orrError("Reddit answered with an error (" + res.status + ")", "HTTP" + res.status);
    let j = null;
    try { j = await res.json(); } catch (e) { /* some endpoints answer with an empty body */ }
    const errs = j && j.json && j.json.errors;
    if (errs && errs.length) throw orrError(String(errs[0][1] || errs[0][0] || "Reddit refused that"), String(errs[0][0] || ""));
    return j || {};
  }
  // Log out the way new Reddit's own user menu does: a JSON POST to
  // /svc/shreddit/account/logout carrying the csrf_token cookie (its fetch wrapper adds
  // that to every same-origin JSON POST). Old reddit's /logout link only opened a
  // new-Reddit page, still logged in. Then the page again, logged out — or the front page
  // from one that needs a login (your inbox, saved, upvoted…).
  async function logOut(link) {
    if (link.dataset.orrBusy) return;
    link.dataset.orrBusy = "1";
    link.textContent = "logging out…";
    const m = /(?:^|;\s*)csrf_token=([^;]*)/.exec(document.cookie);
    const body = { 0: "1" };
    if (m && m[1]) body.csrf_token = decodeURIComponent(m[1]);
    let res = null;
    try {
      res = await fetch(location.origin + "/svc/shreddit/account/logout", {
        method: "POST", credentials: "include",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    } catch (e) { /* below */ }
    if (!res || !res.ok) {
      delete link.dataset.orrBusy;
      link.textContent = "logout";
      showToast("couldn't log out — " + (res ? "Reddit answered " + res.status : "network error") + "; try again");
      return;
    }
    const ur = ORR.isUserRoute(location);
    const needsLogin = (ORR.isMessageRoute && ORR.isMessageRoute(location)) || (ur && OWN_USER_TABS.indexOf(ur.section) >= 0);
    if (needsLogin) location.assign("/");
    else location.reload();
  }

  // Full data for one post / comment (raw_json, like the rest of the page).
  async function fetchThingData(name) {
    const r = await redditFetch(location.origin + "/api/info.json?raw_json=1&id=" + encodeURIComponent(name));
    if (!r.ok) return null;
    const j = await r.json();
    const c = j && j.data && j.data.children && j.data.children[0];
    return c && c.data ? c.data : null;
  }

  // Logged in: html.orr-logged-in (CSS reveals the account buttons), your own posts /
  // comments get .orr-mine (edit / delete), and the comment box gets filled in.
  function applyLoginState(scope) {
    const me = myName();
    document.documentElement.classList.toggle("orr-logged-in", !!me);
    if (!me) { paintLocalSaved(scope); return; }
    const lc = me.toLowerCase();
    const root = scope && scope.querySelectorAll ? scope : document;
    const mark = (t) => t.classList.toggle("orr-mine", (t.getAttribute("data-author") || "").toLowerCase() === lc);
    if (root.matches && root.matches(".thing[data-author]")) mark(root);
    root.querySelectorAll(".thing[data-author]").forEach(mark);
    document.querySelectorAll(".orr-topform").forEach((ph) => {
      if (!ph.querySelector("form")) ph.appendChild(makeEditor("top", ph.getAttribute("data-thing") || ""));
    });
  }
  function loginNudge(what) {
    showToast("you need to log in to " + what);
    const t = document.getElementById("orr-toast");
    if (!t) return;
    const a = document.createElement("a");
    a.href = "/login/?dest=" + encodeURIComponent(location.href);
    a.textContent = "log in";
    t.appendChild(document.createTextNode(" — "));
    t.appendChild(a);
  }
  function thingOf(el) {
    return el && el.closest ? el.closest(".thing[data-fullname]") : null;
  }
  // Every action needs you logged in; nudge (and say so) when you're not.
  async function needLogin(what) {
    await fetchMe();
    if (myName()) return false;
    loginNudge(what);
    return true;
  }

  // ---- voting ----
  function setVoteUi(thing, dir) {
    const vs = dir === 1 ? "likes" : dir === -1 ? "dislikes" : "unvoted";
    const midcol = thing.querySelector(":scope > .midcol");
    [midcol, thing.querySelector(":scope > .entry")].forEach((el) => {
      if (!el) return;
      el.classList.remove("likes", "dislikes", "unvoted");
      el.classList.add(vs);
    });
    if (midcol) {
      const up = midcol.querySelector(".arrow.up, .arrow.upmod");
      const down = midcol.querySelector(".arrow.down, .arrow.downmod");
      if (up) { up.classList.toggle("upmod", dir === 1); up.classList.toggle("up", dir !== 1); up.setAttribute("aria-pressed", String(dir === 1)); }
      if (down) { down.classList.toggle("downmod", dir === -1); down.classList.toggle("down", dir !== -1); down.setAttribute("aria-pressed", String(dir === -1)); }
    }
    const base = parseInt(thing.dataset.orrBase, 10);
    thing.querySelectorAll(":scope > .midcol > .score, :scope > .entry > .tagline .score").forEach((sc) => {
      sc.classList.remove("likes", "dislikes", "unvoted");
      sc.classList.add(vs);
      if (isNaN(base)) return; // score hidden
      const n = base + dir;
      if (sc.parentElement.classList.contains("midcol")) {
        if (sc.textContent.trim() !== "\u2022") { sc.textContent = scoreText(n); sc.title = String(n); } // (• = score hidden)
      } else if (/point/.test(sc.textContent)) {
        sc.textContent = n + (n === 1 ? " point" : " points");
      }
    });
  }
  // Clicking the arrow you already voted with takes the vote back, like old reddit.
  async function vote(thing, clicked) {
    if (!thing || (await needLogin("vote"))) return;
    if (thing.dataset.archived === "true") { showToast("this is archived — voting is closed"); return; }
    const midcol = thing.querySelector(":scope > .midcol");
    if (!midcol || thing.dataset.orrVoting) return;
    const prev = midcol.classList.contains("likes") ? 1 : midcol.classList.contains("dislikes") ? -1 : 0;
    const dir = prev === clicked ? 0 : clicked;
    // Reddit's score already counts your vote; keep the score without it to add back
    if (thing.dataset.orrBase == null && /^-?\d+$/.test(thing.dataset.score || "")) thing.dataset.orrBase = String(parseInt(thing.dataset.score, 10) - prev);
    setVoteUi(thing, dir);
    thing.dataset.orrVoting = "1";
    try {
      await authedPost("/api/vote", { id: thing.dataset.fullname, dir: String(dir), rank: "2" });
      trackUserVote(thing.getAttribute("data-author"), dir - prev);
    } catch (e) {
      setVoteUi(thing, prev);
      showToast("couldn't vote: " + e.message);
    } finally {
      delete thing.dataset.orrVoting;
    }
  }
  // RES-style vote weight: your net votes on each user, shown as [+3] after their name.
  function trackUserVote(author, delta) {
    if (!author || author === "[deleted]" || !delta) return;
    const k = author.toLowerCase();
    const v = Object.assign({}, dataCache.userVotes || {});
    v[k] = (v[k] || 0) + delta;
    if (!v[k]) delete v[k];
    dataCache.userVotes = v;
    try { ORR.setPrefs({ userVotes: v }); } catch (e) { /* ignore */ }
    patchUserVotes(document);
  }
  function patchUserVotes(scope) {
    const root = scope && scope.querySelectorAll ? scope : document;
    const v = dataCache.userVotes || {};
    root.querySelectorAll("a.author").forEach((a) => {
      const m = /\/user\/([^/?#]+)/.exec(a.getAttribute("href") || "");
      if (!m) return;
      const tag = a.nextElementSibling && a.nextElementSibling.classList.contains("orr-usertag") ? a.nextElementSibling : null;
      const after = tag || a;
      let badge = after.nextElementSibling && after.nextElementSibling.classList.contains("orr-uservotes") ? after.nextElementSibling : null;
      const n = v[decodeURIComponent(m[1]).toLowerCase()] || 0;
      if (!n) { if (badge) badge.remove(); return; }
      if (!badge) {
        badge = document.createElement("span");
        after.insertAdjacentElement("afterend", badge);
      }
      badge.className = "orr-uservotes " + (n > 0 ? "orr-uv-pos" : "orr-uv-neg");
      badge.textContent = "[" + (n > 0 ? "+" : "") + n + "]";
      badge.title = "your net votes on u/" + decodeURIComponent(m[1]) + "'s posts and comments";
    });
  }

  // ---- save / hide ----
  function paintSaved(thing, on) {
    if (on) thing.dataset.saved = "true"; else delete thing.dataset.saved;
    thing.querySelectorAll(":scope > .entry .flat-list.buttons .orr-save").forEach((x) => { x.textContent = on ? "unsave" : "save"; });
  }
  // Saving logged out: Reddit keeps nothing for you then, so "save" on a post notes it here
  // (savedPosts, in storage.local: kept until you unsave it, as Reddit keeps a logged-in save;
  // in Options' export; "Clear read thread data" leaves it). It holds what the "saved" page
  // needs to list the post without asking Reddit:
  //   t3 → { at: when saved, title, url, sr, permalink, p (see threadPathOf), author, created,
  //          domain, nsfw, flair, c: its comment count when you last read it,
  //          n: the latest count seen (a check, a peek, a listing) }
  // Not when you last saw or read it: that would be a record of logged-out reading, on disk.
  // Posts only: a comment's "save" still asks you to log in.
  function savedRecOf(t3) {
    const m = dataCache.savedPosts;
    return (m && Object.prototype.hasOwnProperty.call(m, t3) && m[t3]) || null;
  }
  // Change savedPosts: fn(map) changes it in place (returns false when there's nothing to
  // change). It runs on this page's copy now, then on what's stored, read again first (another
  // tab may have changed it since).
  function updateSaved(fn) {
    fn(dataCache.savedPosts || (dataCache.savedPosts = {}));
    recordQueue = recordQueue.then(async () => {
      const cur = await api.storage.local.get({ savedPosts: null }).catch(() => ({}));
      const m = (cur && cur.savedPosts) || {};
      if (fn(m) === false) return;
      await api.storage.local.set({ savedPosts: m });
    }).catch(() => {});
  }
  function savedFromThing(thing) {
    const t3 = thing.getAttribute("data-fullname");
    const a = thing.querySelector(":scope > .entry a.title");
    const permalink = thing.getAttribute("data-permalink") || "";
    const c = parseInt(thing.getAttribute("data-comments") || "0", 10) || 0;
    const now = Math.floor(nowMsNow() / 1000);
    const rec = {
      at: now, title: a ? a.textContent.replace(/\s+/g, " ").trim() : "", url: (a && a.getAttribute("href")) || permalink,
      sr: thing.getAttribute("data-subreddit") || "", permalink,
      author: thing.getAttribute("data-author") || "", created: parseInt(thing.getAttribute("data-created") || "0", 10) || 0,
      domain: thing.getAttribute("data-domain") || "", nsfw: thing.getAttribute("data-nsfw") === "true",
      flair: thing.getAttribute("data-flair") || "", c, n: c,
    };
    const p = threadPathKey(t3, permalink);
    if (p) rec.p = p;
    return rec;
  }
  function toggleLocalSave(thing) {
    const t3 = thing.getAttribute("data-fullname");
    if (!/^t3_[a-z0-9]+$/i.test(t3 || "")) return;
    const was = !!savedRecOf(t3);
    const first = !was && !Object.keys(dataCache.savedPosts || {}).length;
    paintSaved(thing, !was);
    const rec = was ? null : savedFromThing(thing);
    updateSaved((m) => {
      if (was) { if (!m[t3]) return false; delete m[t3]; }
      else if (m[t3]) return false;
      else m[t3] = Object.assign({}, rec);
    });
    if (readStat && readStat.saved && thing.closest(".orr-saved-page")) {
      // (on the saved page the row stays, to save it again: the box's counts leave it out meanwhile)
      const k = was ? -1 : 1, s = readStat, i = s.list.findIndex((x) => x.t3 === t3);
      s.n += k;
      if (i >= 0 && i < s.pos) { // (counted already)
        const h = freshCheck(t3);
        s.checked += k;
        if (!h) s.failed += k;
        else if (!h.d) s.gone += k;
        else if (thing.classList.contains("orr-has-new")) s.shown += k;
      }
      renderReadStatus();
    }
    if (first) showToast("Saved in this browser: \"saved\" at the top lists it, until you unsave it.");
  }
  // Logged out, the posts you saved say "unsave" wherever they show (their data says "saved" only
  // for Reddit's own saves, logged in). Not before Reddit has said that you are logged out: until
  // then the posts may be yours, saved there.
  function paintLocalSaved(scope) {
    if (myName() || !meSure || !dataCache.savedPosts) return;
    (scope || document).querySelectorAll(".thing.link[data-fullname]").forEach((t) => {
      const on = !!savedRecOf(t.getAttribute("data-fullname"));
      if (on !== (t.dataset.saved === "true")) paintSaved(t, on);
    });
  }
  // A saved post's comment count, seen somewhere (a check, a peek, a listing): noted as n, for the
  // saved page's "new comments". read: you've just read it, so c moves up too.
  function noteSavedCount(t3, count, read) {
    const r = savedRecOf(t3);
    if (!r || typeof count !== "number" || (!read && count === r.n)) return;
    if (count === r.n && count === r.c) return; // (known: nothing to write)
    updateSaved((m) => {
      const x = m[t3];
      if (!x) return false;
      x.n = count;
      if (read) x.c = count;
    });
  }
  async function toggleSave(el) {
    const thing = thingOf(el);
    if (!thing) return;
    await fetchMe();
    if (!myName() && meSure && thing.classList.contains("link")) { toggleLocalSave(thing); return; } // (logged out: see savedPosts)
    if (await needLogin("save")) return;
    if (thing.dataset.orrSaving) return;
    const was = thing.dataset.saved === "true";
    const paint = (on) => paintSaved(thing, on);
    paint(!was);
    thing.dataset.orrSaving = "1";
    try {
      await authedPost(was ? "/api/unsave" : "/api/save", { id: thing.dataset.fullname });
    } catch (e) {
      paint(was);
      showToast("couldn't " + (was ? "unsave" : "save") + ": " + e.message);
    } finally {
      delete thing.dataset.orrSaving;
    }
  }
  // Hiding a post in a listing takes it off the page (with undo); on its comments page
  // or your "hidden" tab the button just flips to unhide / hide.
  function paintHidden(thing, on, removeFromList) {
    if (on) thing.dataset.hidden = "true"; else delete thing.dataset.hidden;
    thing.querySelectorAll(":scope > .entry .flat-list.buttons .orr-hide").forEach((x) => { x.textContent = on ? "unhide" : "hide"; });
    if (removeFromList) thing.classList.toggle("orr-hidden-post", on);
  }
  async function toggleHide(el) {
    const thing = thingOf(el);
    if (!thing || !thing.classList.contains("link") || (await needLogin("hide posts"))) return;
    if (thing.dataset.orrHiding) return;
    const was = thing.dataset.hidden === "true";
    const removeFromList = !document.querySelector(".commentarea") && !/\/hidden\/?$/.test(location.pathname);
    paintHidden(thing, !was, removeFromList);
    thing.dataset.orrHiding = "1";
    try {
      await authedPost(was ? "/api/unhide" : "/api/hide", { id: thing.dataset.fullname });
      if (!was && removeFromList) {
        showToast("post hidden", async () => {
          paintHidden(thing, false, true);
          try { await authedPost("/api/unhide", { id: thing.dataset.fullname }); }
          catch (e) { paintHidden(thing, true, true); showToast("couldn't unhide: " + e.message); }
        });
      }
    } catch (e) {
      paintHidden(thing, was, removeFromList);
      showToast("couldn't " + (was ? "unhide" : "hide") + ": " + e.message);
    } finally {
      delete thing.dataset.orrHiding;
    }
  }

  // ---- report ----
  // The choices: the subreddit's rules, then Reddit's own (both from about/rules.json),
  // then "other" with your own words.
  function reportFormHtml(rules, sub) {
    const subRules = ((rules && rules.rules) || []).map((r) => r.violation_reason || r.short_name).filter(Boolean);
    let siteRules = ((rules && rules.site_rules) || []).filter((x) => typeof x === "string" && x);
    if (!subRules.length && !siteRules.length) siteRules = ["Spam", "Personal and confidential information", "Threatening, harassing, or inciting violence"];
    const opt = (kind, text) =>
      `<label class="orr-rf-opt"><input type="radio" name="orr-reason" data-kind="${kind}" data-text="${esc(text)}"> ${esc(text)}</label>`;
    let h = `<div class="orr-rf-title">report this — why?</div>`;
    if (subRules.length) h += `<div class="orr-rf-group">it breaks r/${esc(sub)}'s rules:</div>` + subRules.map((t) => opt("rule", t)).join("");
    if (siteRules.length) h += `<div class="orr-rf-group">it breaks Reddit's rules:</div>` + siteRules.map((t) => opt("site", t)).join("");
    h += `<label class="orr-rf-opt"><input type="radio" name="orr-reason" data-kind="other"> other: ` +
      `<input type="text" name="other_reason" maxlength="100" placeholder="(maximum 100 characters)" aria-label="other reason"></label>`;
    h += `<div class="orr-rf-buttons"><button type="submit" class="orr-rf-submit" disabled>submit</button> ` +
      `<button type="button" class="orr-rf-cancel">cancel</button> <span class="status" role="status" aria-live="polite"></span></div>`;
    return h;
  }
  async function openReport(el) {
    const thing = thingOf(el);
    if (!thing || (await needLogin("report"))) return;
    const entry = thing.querySelector(":scope > .entry");
    const buttons = entry && entry.querySelector(".flat-list.buttons"); // (a post's are inside .top-matter)
    if (!buttons) return;
    const open = entry.querySelector("form.orr-reportform");
    if (open) { open.remove(); return; } // a second click closes it
    const post = document.querySelector("#siteTable > .thing.link");
    const sub = thing.getAttribute("data-subreddit") || (document.querySelector(".commentarea") && post ? post.getAttribute("data-subreddit") : "") || "";
    const form = document.createElement("form");
    form.className = "orr-reportform";
    form.action = "#";
    form.setAttribute("data-thing", thing.dataset.fullname);
    form.setAttribute("data-sub", sub);
    form.innerHTML = `<div class="orr-rf-title">loading the rules…</div>`;
    buttons.insertAdjacentElement("afterend", form);
    let rules = null;
    try { rules = sub ? (await fetchAboutRules(sub)).rules : null; } catch (e) { /* use the defaults */ }
    if (!form.isConnected) return;
    form.innerHTML = reportFormHtml(rules, sub);
  }
  async function submitReport(form) {
    const sel = form.querySelector("input[name='orr-reason']:checked");
    const status = form.querySelector(".status");
    if (!sel || form.dataset.busy) return;
    const kind = sel.getAttribute("data-kind");
    let text = sel.getAttribute("data-text") || "";
    if (kind === "other") {
      const o = form.querySelector("input[name='other_reason']");
      text = ((o && o.value) || "").trim().slice(0, 100);
      if (!text) { status.textContent = "say what's wrong"; status.classList.add("error"); if (o) o.focus(); return; }
    }
    const thingId = form.getAttribute("data-thing");
    const params = { api_type: "json", thing_id: thingId, reason: text.slice(0, 100), sr_name: form.getAttribute("data-sub") || "" };
    params[kind === "rule" ? "rule_reason" : kind === "site" ? "site_reason" : "other_reason"] = text.slice(0, 100);
    form.dataset.busy = "1";
    form.querySelectorAll("button, input").forEach((x) => { x.disabled = true; });
    status.classList.remove("error");
    status.textContent = "sending…";
    try {
      await authedPost("/api/report", params);
      const thing = document.getElementById("thing_" + thingId);
      const link = thing && thing.querySelector(":scope > .entry .flat-list.buttons .orr-report");
      if (link) { link.textContent = "reported"; link.classList.add("orr-reported"); }
      form.innerHTML = `<div class="orr-rf-done">thanks for reporting — it's on its way to the moderators.</div>`;
      setTimeout(() => form.remove(), 6000);
    } catch (e) {
      delete form.dataset.busy;
      form.querySelectorAll("button, input").forEach((x) => { x.disabled = false; });
      status.classList.add("error");
      status.textContent = e.message;
    }
  }

  // ---- reply / comment / edit (the editor) ----
  const drafts = new Map(); // "<kind>:<fullname>" → text you haven't sent (kept while this tab stays open)
  function makeEditor(kind, thing, text) {
    const tmp = document.createElement("div");
    tmp.innerHTML = editorHtml(kind, thing);
    const form = tmp.firstElementChild;
    form.querySelector("textarea").value = text != null ? text : drafts.get(kind + ":" + thing) || "";
    updatePreview(form);
    return form;
  }
  function updatePreview(form) {
    const ta = form.querySelector("textarea");
    const box = form.querySelector(".orr-ed-preview-box");
    const v = ta.value;
    if (box) {
      box.hidden = !v.trim();
      box.querySelector(".orr-ed-preview").innerHTML = v.trim() ? mdPreview(v) : "";
    }
    if (form.dataset.kind !== "edit") drafts.set(form.dataset.kind + ":" + form.dataset.thing, v);
  }
  function setEdStatus(form, text, isError) {
    const st = form.querySelector(".usertext-buttons .status");
    if (!st) return;
    st.textContent = text || "";
    st.classList.toggle("error", !!isError);
  }
  function focusEditor(form) {
    const ta = form.querySelector("textarea");
    try { ta.focus({ preventScroll: true }); } catch (e) { ta.focus(); }
    form.scrollIntoView({ block: "nearest", behavior: SB });
  }
  async function openReply(el) {
    const thing = thingOf(el);
    if (!thing || (await needLogin("reply"))) return;
    const name = thing.dataset.fullname;
    const isMessage = thing.classList.contains("message");
    const entry = thing.querySelector(":scope > .entry");
    const child = isMessage ? null : thing.querySelector(":scope > .child");
    const existing = (child && child.querySelector(":scope > form.orr-editor")) || (entry && entry.querySelector(":scope > form.orr-editor:not([data-kind='edit'])"));
    if (existing) { focusEditor(existing); return; }
    const form = makeEditor(isMessage ? "message" : "reply", name);
    if (child) child.insertBefore(form, child.firstChild);
    else if (entry) entry.appendChild(form); // a comment on a profile page, or an inbox item
    focusEditor(form);
  }
  async function openEdit(el) {
    const thing = thingOf(el);
    if (!thing || (await needLogin("edit"))) return;
    const entry = thing.querySelector(":scope > .entry");
    if (!entry) return;
    const open = entry.querySelector("form.orr-editor[data-kind='edit']");
    if (open) { focusEditor(open); return; }
    const name = thing.dataset.fullname;
    const isPost = /^t3_/.test(name);
    let src = null;
    try {
      const d = await fetchThingData(name); // your current markdown (the page only has the HTML)
      src = d ? (isPost ? d.selftext : d.body) : null;
    } catch (e) { /* below */ }
    if (src == null) { showToast("couldn't load the text to edit — try again"); return; }
    const form = makeEditor("edit", name, src);
    if (isPost) {
      let ex = entry.querySelector(":scope > .expando");
      if (!ex) { ex = document.createElement("div"); ex.className = "expando"; entry.appendChild(ex); }
      ex.style.display = "";
      const btn = entry.querySelector(":scope > .top-matter > .expando-button, :scope > .expando-button");
      if (btn) { btn.classList.remove("collapsed"); btn.classList.add("expanded"); btn.setAttribute("aria-expanded", "true"); }
      const body = ex.querySelector(".usertext-body");
      const box = body ? body.closest(".expando-container") || body : null;
      if (box) { box.style.display = "none"; box.insertAdjacentElement("afterend", form); }
      else ex.appendChild(form);
    } else {
      const body = entry.querySelector(":scope > .usertext-body");
      if (body) { body.style.display = "none"; body.insertAdjacentElement("afterend", form); }
      else entry.appendChild(form);
    }
    focusEditor(form);
  }
  function closeEditor(form) {
    if (form.classList.contains("orr-bigedit")) toggleBigEditor(form);
    const kind = form.dataset.kind;
    if (kind === "top") {
      form.querySelector("textarea").value = "";
      drafts.delete("top:" + form.dataset.thing);
      updatePreview(form);
      setEdStatus(form, "");
      return;
    }
    if (kind === "edit") {
      const hidden = form.previousElementSibling;
      if (hidden && hidden.style.display === "none") hidden.style.display = "";
    }
    form.remove(); // (an unsent reply stays in drafts for next time)
  }
  function toggleBigEditor(form) {
    const on = form.classList.toggle("orr-bigedit");
    document.documentElement.classList.toggle("orr-bigedit-open", !!document.querySelector(".orr-editor.orr-bigedit"));
    const a = form.querySelector(".orr-ed-big");
    if (a) a.textContent = on ? "small editor" : "big editor";
    focusEditor(form);
  }
  function toggleFormattingHelp(form, link) {
    const open = form.querySelector(".orr-markhelp");
    if (open) open.remove();
    else form.querySelector(".bottom-area").insertAdjacentHTML("afterend", MARKHELP_HTML);
    link.setAttribute("aria-expanded", open ? "false" : "true");
  }
  // What Reddit answered for a new / edited comment → its full data. Old-style
  // answers carry only a few fields, so read it back through /api/info.json.
  async function postedThing(j, fallbackName) {
    const t = j && j.json && j.json.data && j.json.data.things && j.json.data.things[0];
    const d = (t && t.data) || {};
    const name = d.name || (/^t\d_/.test(d.id || "") ? d.id : t && t.kind && d.id ? t.kind + "_" + d.id : "") || fallbackName || "";
    if (name && !/^t4_/.test(name)) {
      try { const full = await fetchThingData(name); if (full) return full; } catch (e) { /* below */ }
    }
    if (d.author && d.body_html != null) return d;
    return name ? { name, id: name.replace(/^t\d_/, "") } : null;
  }
  async function submitEditor(form) {
    if (form.dataset.busy) return;
    const ta = form.querySelector("textarea");
    const btn = form.querySelector("button.save");
    const text = ta.value;
    if (!text.trim()) { setEdStatus(form, "we need something here", true); ta.focus(); return; }
    const kind = form.dataset.kind;
    const target = form.dataset.thing;
    form.dataset.busy = "1";
    btn.disabled = true;
    ta.readOnly = true;
    setEdStatus(form, "submitting…");
    try {
      if (kind === "edit") {
        const j = await authedPost("/api/editusertext?raw_json=1", { api_type: "json", thing_id: target, text });
        applyEdit(form, target, (await postedThing(j, target)) || {}, text);
      } else {
        const j = await authedPost("/api/comment?raw_json=1", { api_type: "json", thing_id: target, text });
        drafts.delete(kind + ":" + target);
        placeNewComment(form, await postedThing(j, null), text);
      }
    } catch (e) {
      let msg = e.message;
      // (Reddit answers a comment from someone banned from the subreddit with a bare
      // "500 reddit broke!", so any HTTP error gets the subreddit checked)
      if (kind !== "edit" && /^HTTP\d|NOTALLOWED|BANNED|RESTRICTED/i.test(e.code || "")) msg = await explainCommentRefusal(form, e);
      if (form.isConnected) setEdStatus(form, msg, true);
    } finally {
      delete form.dataset.busy;
      btn.disabled = false;
      ta.readOnly = false;
    }
  }
  function placeNewComment(form, d, text) {
    const kind = form.dataset.kind;
    const note = (html) => {
      const entry = form.parentElement;
      closeEditor(form);
      if (entry) entry.insertAdjacentHTML("beforeend", `<div class="orr-sent-note">${html}</div>`);
    };
    if (kind === "message") { note("your reply has been sent."); return; }
    if (!d || !d.name) { setEdStatus(form, "posted — reload the page to see it"); if (kind === "top") form.querySelector("textarea").value = ""; return; }
    const data = Object.assign({ author: myName(), score: 1, likes: true, created_utc: Date.now() / 1000, replies: "" }, d);
    if (!data.body_html) data.body_html = '<div class="md">' + mdPreview(text) + "</div>";
    const post = document.querySelector("#siteTable > .thing.link");
    const html = buildComment(data, { linkId: post ? post.dataset.fullname : "", nowMs: Date.now() });
    if (kind === "top") {
      const st = document.querySelector(".commentarea > .sitetable");
      if (!st) return;
      st.querySelectorAll(":scope > .thing:not([data-fullname])").forEach((x) => x.remove()); // "No comments yet."
      st.insertAdjacentHTML("afterbegin", html);
      closeEditor(form); // (clears the box; it stays for the next comment)
    } else if (form.parentElement && form.parentElement.classList.contains("child")) {
      const child = form.parentElement;
      form.remove();
      child.insertAdjacentHTML("afterbegin", html);
    } else {
      note(`your reply was posted${data.permalink ? ` — <a href="${esc(data.permalink)}">view it</a>` : ""}.`);
      return;
    }
    const el = document.getElementById("thing_" + data.name);
    if (!el) return;
    patchTags(el);
    enhanceNewItems(el);
    enhanceComments(el);
    flash(el);
  }
  function applyEdit(form, name, d, text) {
    const isPost = /^t3_/.test(name);
    const html = (isPost ? d.selftext_html : d.body_html) || '<div class="md">' + mdPreview(text) + "</div>";
    const hidden = form.previousElementSibling;
    if (hidden && hidden.style.display === "none") {
      if (hidden.classList.contains("usertext-body")) hidden.innerHTML = html;
      else { const b = hidden.querySelector(".usertext-body"); if (b) b.innerHTML = html; }
      hidden.style.display = "";
    } else if (isPost) {
      form.insertAdjacentHTML("beforebegin", selfTextBox(html));
    }
    if (form.classList.contains("orr-bigedit")) toggleBigEditor(form);
    form.remove();
    const thing = document.getElementById("thing_" + name);
    if (thing) { inlineImages(thing); fixBodyLinks(thing); flash(thing); }
  }

  // ---- subreddits you can't comment in (banned, or approved users only) ----
  // The thread page says so up front instead of offering a comment box that Reddit
  // would refuse; a refusal that still happens (a stale page, a reply from your
  // profile or inbox) is explained the same way.
  async function freshAbout(sub) {
    const r = await redditFetch(location.origin + "/r/" + encodeURIComponent(sub) + "/about.json?raw_json=1");
    if (!r.ok) return null;
    const about = await r.json();
    const hit = aboutCache.get(sub.toLowerCase());
    if (hit) hit.v = Object.assign({}, hit.v, { about }); // the sidebar's copy too
    return about;
  }
  function applyCommentBlock(block) {
    const area = document.querySelector(".commentarea");
    if (!area || !block) return;
    area.classList.add("orr-noreply"); // hides every reply link
    let note = area.querySelector(":scope > .orr-closed-note");
    if (!note) {
      note = document.createElement("div");
      note.className = "orr-li-only orr-closed-note orr-cant-comment";
      const top = area.querySelector(":scope > .orr-topform");
      const ta = top && top.querySelector("textarea");
      if (top && !(ta && ta.value.trim())) top.replaceWith(note);
      else area.insertBefore(note, top || area.querySelector(":scope > .sitetable")); // (keep what you typed)
    }
    note.textContent = block.text;
    // reply boxes nobody has typed in yet go too (ones with text keep it, and say why)
    area.querySelectorAll("form.orr-editor:not([data-kind='edit'])").forEach((f) => {
      if (!f.querySelector("textarea").value.trim()) f.remove();
    });
  }
  async function checkCommentBlock(sub) {
    if (!sub || noJson()) return;
    await fetchMe();
    if (!myName()) return;
    let v = null;
    try { v = await fetchAboutRules(sub); } catch (e) { return; }
    const block = commentBlock(v && v.about);
    const post = document.querySelector("#siteTable > .thing.link");
    if (block && post && (post.getAttribute("data-subreddit") || "").toLowerCase() === sub.toLowerCase()) applyCommentBlock(block);
  }
  // A comment Reddit refused: say why if the subreddit tells us (banned / approved
  // only), else the likely reasons for a 403.
  async function explainCommentRefusal(form, e) {
    const target = document.getElementById("thing_" + form.dataset.thing);
    const post = document.querySelector("#siteTable > .thing.link");
    const sub = (target && target.getAttribute("data-subreddit")) || (post && post.getAttribute("data-subreddit")) || "";
    let block = null;
    if (sub) { try { block = commentBlock(await freshAbout(sub)); } catch (err) { /* below */ } }
    if (block) {
      const onThisThread = post && (post.getAttribute("data-subreddit") || "").toLowerCase() === sub.toLowerCase();
      if (onThisThread) applyCommentBlock(block);
      return block.text;
    }
    if (e.code === "HTTP403" && sub) return e.message + ` — the thread may be locked, or you may not be allowed to comment in r/${sub}.`;
    return e.message;
  }

  // ---- delete (your own) ----
  function confirmDelete(link) {
    const li = link.parentElement;
    if (!li || li.querySelector(".orr-del-confirm")) return;
    link.style.display = "none";
    const span = document.createElement("span");
    span.className = "orr-del-confirm";
    span.innerHTML = 'are you sure? <a href="javascript:void(0)" class="orr-del-yes" role="button">yes</a> / ' +
      '<a href="javascript:void(0)" class="orr-del-no" role="button">no</a>';
    li.appendChild(span);
  }
  function cancelDelete(el) {
    const li = el.closest("li");
    const span = li && li.querySelector(".orr-del-confirm");
    if (span) span.remove();
    const link = li && li.querySelector(".orr-delete");
    if (link) link.style.display = "";
  }
  async function doDelete(el) {
    const thing = thingOf(el);
    const span = el.closest(".orr-del-confirm");
    if (!thing || !span || (await needLogin("delete"))) return;
    span.textContent = "deleting…";
    try {
      await authedPost("/api/del", { id: thing.dataset.fullname });
      markDeleted(thing);
    } catch (e) {
      cancelDelete(span);
      showToast("couldn't delete: " + e.message);
    }
  }
  function markDeleted(thing) {
    const isPost = thing.classList.contains("link");
    if (isPost && !document.querySelector(".commentarea")) { thing.classList.add("orr-hidden-post"); showToast("deleted"); return; }
    const entry = thing.querySelector(":scope > .entry");
    if (!entry) return;
    const body = isPost ? entry.querySelector(":scope > .expando .usertext-body") : entry.querySelector(":scope > .usertext-body");
    if (body) body.innerHTML = '<div class="md"><p>[deleted]</p></div>';
    const author = entry.querySelector(":scope > .tagline a.author, :scope > .top-matter .tagline a.author");
    if (author) { const s = document.createElement("span"); s.textContent = "[deleted]"; author.replaceWith(s); }
    entry.querySelectorAll(".flat-list.buttons > li.orr-li-only, .flat-list.buttons > li.orr-lo-link, .flat-list.buttons > li.orr-own-only").forEach((li) => li.remove());
    thing.classList.remove("orr-mine");
    thing.setAttribute("data-author", "[deleted]");
  }

  // ---- join / leave (sidebar) ----
  async function toggleSubscribe(opt) {
    const box = opt.closest(".subscribe-button");
    if (!box || box.dataset.busy || (await needLogin("join subreddits"))) return;
    const joining = opt.classList.contains("add");
    const wasIn = box.querySelector(".option.remove").classList.contains("active");
    if (box.dataset.base == null) box.dataset.base = String((parseInt(box.getAttribute("data-subscribers"), 10) || 0) - (wasIn ? 1 : 0));
    const paint = (inSub) => {
      box.querySelector(".option.add").classList.toggle("active", !inSub);
      box.querySelector(".option.remove").classList.toggle("active", inSub);
      const num = box.parentElement && box.parentElement.querySelector(".subscribers .number");
      if (num) num.textContent = formatNumber(parseInt(box.dataset.base, 10) + (inSub ? 1 : 0));
    };
    paint(joining);
    box.dataset.busy = "1";
    try {
      await authedPost("/api/subscribe", { action: joining ? "sub" : "unsub", sr: box.getAttribute("data-sr"), skip_initial_defaults: "true" });
      aboutCache.clear(); // about.json's user_is_subscriber changed
    } catch (e) {
      paint(wasIn);
      showToast("couldn't " + (joining ? "join" : "leave") + ": " + e.message);
    } finally {
      delete box.dataset.busy;
    }
  }

  // ---- inbox ----
  // Like old reddit, opening the inbox marks what it shows as read (they keep the
  // "new" highlight on the page); "mark unread" / "mark read" flip one back.
  function markShownRead(scope) {
    const route = ORR.isMessageRoute(location);
    if (!route || route.where === "sent") return;
    const root = scope && scope.querySelectorAll ? scope : document;
    const items = Array.from(root.querySelectorAll(".thing.message[data-new='true']"));
    if (!items.length) return;
    authedPost("/api/read_message", { id: items.map((t) => t.dataset.fullname).join(",") })
      .then(() => {
        items.forEach((t) => {
          t.dataset.new = "false";
          const a = t.querySelector(":scope > .entry .flat-list.buttons .orr-markread");
          if (a) a.textContent = "mark unread";
        });
        refreshHeader();
      })
      .catch(() => { /* they stay unread */ });
  }
  async function toggleMarkRead(el) {
    const thing = thingOf(el);
    if (!thing || thing.dataset.orrMarking || (await needLogin("do that"))) return;
    const unread = thing.dataset.new === "true";
    const paint = (isUnread) => {
      thing.dataset.new = String(isUnread);
      thing.classList.toggle("new", isUnread);
      el.textContent = isUnread ? "mark read" : "mark unread";
    };
    paint(!unread);
    thing.dataset.orrMarking = "1";
    try {
      await authedPost(unread ? "/api/read_message" : "/api/unread_message", { id: thing.dataset.fullname });
      refreshHeader();
    } catch (e) {
      paint(unread);
      showToast("couldn't do that: " + e.message);
    } finally {
      delete thing.dataset.orrMarking;
    }
  }
  async function loadMessages(url, firstLoad) {
    const route = ORR.isMessageRoute(url);
    if (!route) return;
    const params = { after: url.searchParams.get("after"), count: url.searchParams.get("count") };
    hideGuard();
    let watchdog = null;
    if (firstLoad) watchdog = setTimeout(() => { if (!active) unhideGuard(); }, 8000);
    const fetchBox = async (after, count) => {
      const q = new URLSearchParams({ raw_json: "1", limit: "25", mark: "false" });
      if (after) { q.set("after", after); q.set("count", String(count || 25)); }
      const res = await redditFetch(location.origin + route.basePath + "/.json?" + q.toString());
      if (!res.ok) { const e = new Error("HTTP " + res.status); e.status = res.status; e.retryAfter = retryAfterOf(res); throw e; }
      return res.json();
    };
    let json;
    try {
      await fetchMe();
      if (!myName()) { const e = new Error("logged out"); e.status = 403; throw e; } // the inbox needs a login: leave it to Reddit
      json = await fetchBox(params.after, params.count);
    } catch (err) {
      if (watchdog) clearTimeout(watchdog);
      if (firstLoad) fallBack("couldn't load the inbox", err); else failNav(url, err.status || 0);
      return;
    }
    if (watchdog) clearTimeout(watchdog);
    await ensureCss();
    const startCount = params.after ? parseInt(params.count || "25", 10) : 0;
    active = true; // before replaceBody(): see loadListing's comment on why
    replaceBody(buildMessagesPage(route, json, { me: meCached, startCount, nowMs: Date.now() }), "messages: " + route.where);
    unhideGuard();
    patchHeader();
    markShownRead(document);
    const l0 = (json && json.data) || {};
    setupInfinite(
      async (after, count) => {
        const j2 = await fetchBox(after, count);
        const kids = (((j2 && j2.data) || {}).children || []).filter((c) => c.data && !document.getElementById("thing_" + c.data.name));
        const html = kids.map((c) => buildMessage(c.data, { sent: route.where === "sent" })).join("");
        return { itemsHtml: html, after: ((j2 && j2.data) || {}).after, addedCount: kids.length };
      },
      l0.after,
      startCount + (l0.children || []).length,
      "no more messages"
    );
  }

  // Clicks on the account buttons (wired from wireNav's click handler).
  function handleActionClick(e) {
    const t = e.target;
    if (!t || !t.closest) return false;
    const stop = () => { e.preventDefault(); e.stopPropagation(); };
    let el;
    if ((el = t.closest(".thing > .midcol > .arrow"))) { stop(); vote(thingOf(el), el.classList.contains("up") || el.classList.contains("upmod") ? 1 : -1); return true; }
    if ((el = t.closest("a.orr-save"))) { stop(); toggleSave(el); return true; }
    if ((el = t.closest("a.orr-hide"))) { stop(); toggleHide(el); return true; }
    if ((el = t.closest("a.orr-report"))) { stop(); if (!el.classList.contains("orr-reported")) openReport(el); return true; }
    if ((el = t.closest(".orr-rf-cancel"))) { stop(); const f = el.closest("form"); if (f) f.remove(); return true; }
    if ((el = t.closest("a.orr-reply"))) { stop(); openReply(el); return true; }
    if ((el = t.closest("a.orr-edit"))) { stop(); openEdit(el); return true; }
    if ((el = t.closest("a.orr-delete"))) { stop(); confirmDelete(el); return true; }
    if ((el = t.closest("a.orr-del-yes"))) { stop(); doDelete(el); return true; }
    if ((el = t.closest("a.orr-del-no"))) { stop(); cancelDelete(el); return true; }
    if ((el = t.closest("form.orr-editor button.cancel"))) { stop(); closeEditor(el.closest("form")); return true; }
    if ((el = t.closest("a.orr-ed-big"))) { stop(); toggleBigEditor(el.closest("form")); return true; }
    if ((el = t.closest("a.orr-ed-help"))) { stop(); toggleFormattingHelp(el.closest("form"), el); return true; }
    if ((el = t.closest(".subscribe-button .option"))) { stop(); toggleSubscribe(el); return true; }
    if ((el = t.closest("a.orr-markread"))) { stop(); toggleMarkRead(el); return true; }
    if ((el = t.closest("a.orr-untrack"))) { stop(); untrackThread(el); return true; }
    if ((el = t.closest("a.orr-read-more"))) { stop(); readBatch(READ_BATCH); return true; }
    if ((el = t.closest("a.orr-read-stop"))) { stop(); stopReadChecks(); return true; }
    if ((el = t.closest("#header-bottom-right a#logout"))) { stop(); logOut(el); return true; }
    return false;
  }
  function wireActions() {
    // live preview while typing
    document.addEventListener("input", (e) => {
      const f = e.target && e.target.closest && e.target.closest("form.orr-editor");
      if (f && e.target.tagName === "TEXTAREA") updatePreview(f);
    });
    // a report reason picked → can submit
    document.addEventListener("change", (e) => {
      const f = e.target && e.target.closest && e.target.closest("form.orr-reportform");
      if (!f) return;
      const b = f.querySelector(".orr-rf-submit");
      if (b) b.disabled = !f.querySelector("input[name='orr-reason']:checked");
      if (e.target.name === "orr-reason" && e.target.getAttribute("data-kind") === "other") {
        const o = f.querySelector("input[name='other_reason']");
        if (o) o.focus();
      }
    });
    document.addEventListener("focusin", (e) => { // typing an "other" reason picks "other"
      if (!(e.target && e.target.name === "other_reason")) return;
      const f = e.target.closest("form.orr-reportform");
      const r = f && f.querySelector("input[name='orr-reason'][data-kind='other']");
      if (r && !r.checked) { r.checked = true; r.dispatchEvent(new Event("change", { bubbles: true })); }
    });
    document.addEventListener("keydown", (e) => {
      if (!active) return;
      const t = e.target;
      // Ctrl/Cmd+Enter sends the comment; Esc leaves the big editor
      const f = t && t.closest && t.closest("form.orr-editor");
      if (f && t.tagName === "TEXTAREA") {
        if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); submitEditor(f); }
        else if (e.key === "Escape" && f.classList.contains("orr-bigedit")) { e.preventDefault(); toggleBigEditor(f); }
        return;
      }
      // Enter / Space on a focused vote arrow votes
      if ((e.key === "Enter" || e.key === " ") && t && t.classList && t.classList.contains("arrow") && t.closest(".midcol")) {
        e.preventDefault();
        e.stopPropagation();
        vote(thingOf(t), t.classList.contains("up") || t.classList.contains("upmod") ? 1 : -1);
      }
    }, true);
  }
  // The keyboard shortcuts' target: the selected item, else (on a comments page) the post.
  function kbTarget() {
    return kbCurrent() || (document.querySelector(".commentarea") ? document.querySelector("#siteTable > .thing.link") : null);
  }

  function wireNav() {
    if (wired) return;
    wired = true;
    wireActions();
    // thread lines light up under the pointer (issue #33); hidden on scroll / leaving the window
    document.addEventListener("mousemove", onThreadLineMove, { passive: true });
    window.addEventListener("scroll", () => showThreadLine(null), { passive: true });
    document.addEventListener("mouseout", (e) => { if (!e.relatedTarget) showThreadLine(null); });

    document.addEventListener(
      "click",
      (e) => {
        if (!active) return;
        if (handleActionClick(e)) return; // vote / save / hide / report / reply / edit / delete / join / inbox
        // Reveal blurred NSFW/spoiler media on first click.
        const blurEl = e.target.closest && e.target.closest(".expando.orr-nsfw:not(.orr-revealed), .expando.orr-spoiler:not(.orr-revealed)");
        if (blurEl) {
          e.preventDefault();
          e.stopPropagation();
          blurEl.classList.add("orr-revealed");
          return;
        }
        // Reveal an inline spoiler tag (>!…!<) in comment/post text. Use the
        // `.revealed` class the bundled old-reddit CSS expects (NOT orr-revealed).
        const spoiler = e.target.closest && e.target.closest(".md-spoiler-text:not(.revealed)");
        if (spoiler) {
          e.preventDefault();
          e.stopPropagation();
          spoiler.classList.add("revealed");
          return;
        }
        // "share" button → toggle the inline share panel (copyable link + socials).
        const shareBtn = e.target.closest && e.target.closest("a.post-sharing-button");
        if (shareBtn) {
          e.preventDefault();
          e.stopPropagation();
          toggleSharePanel(shareBtn);
          return;
        }
        const shareClose = e.target.closest && e.target.closest(".post-sharing .c-close");
        if (shareClose) { e.preventDefault(); e.stopPropagation(); closeSharePanels(); return; }
        const shareOpt = e.target.closest && e.target.closest(".post-sharing-option");
        if (shareOpt) { e.preventDefault(); e.stopPropagation(); openShareIntent(shareOpt); return; }
        const shareInput = e.target.closest && e.target.closest(".post-sharing-link-input");
        if (shareInput) { shareInput.focus(); shareInput.select(); return; } // re-select for easy copy
        // Expand a clamped read comment (fold-read mode) when its own body is clicked.
        // Gated on the read condition (NOT .orr-clamped) so a body revealed later —
        // by expanding a thread or load-more — is always expandable, never hidden.
        const foldBody = e.target.closest && e.target.closest(".commentarea.orr-foldread .usertext-body");
        if (foldBody && foldBody.parentElement && foldBody.parentElement.classList.contains("entry") &&
            !e.target.closest("a, button, .md-spoiler-text, input, textarea")) {
          const c = foldBody.parentElement.parentElement; // .thing.comment > .entry > .usertext-body
          if (c && c.classList.contains("comment") && !c.classList.contains("orr-new") && !c.classList.contains("orr-read-open")) {
            e.preventDefault();
            c.classList.add("orr-read-open");
            return;
          }
        }
        // A thread line → collapse that comment (issue #33).
        const tl = e.button === 0 ? threadLineAt(e) : null;
        if (tl) {
          e.preventDefault();
          const ex = tl.thing.querySelector(":scope > .entry .expand");
          if (ex) toggleCollapse(ex);
          showThreadLine(null);
          return;
        }
        // The short link beside a thread: a click picks all of it, ready to copy (old reddit's).
        if (e.target.id === "shortlink-text" && e.target.select) {
          e.target.select();
          return;
        }
        // "collapse all" / "expand all" next to the comment sort.
        if (e.target.closest && e.target.closest("a.orr-collapse-all")) {
          e.preventDefault();
          collapseAllTop();
          return;
        }
        // Comment collapse toggle.
        const expandLink = e.target.closest && e.target.closest("a.expand");
        if (expandLink) {
          e.preventDefault();
          e.stopPropagation();
          toggleCollapse(expandLink);
          return;
        }
        // "parent" link → scroll to & flash the parent comment.
        const parentLink = e.target.closest && e.target.closest("a.orr-parent");
        if (parentLink) {
          e.preventDefault();
          e.stopPropagation();
          const c = parentLink.closest(".thing.comment");
          const p = c && parentOf(c);
          if (p) { p.scrollIntoView({ block: "start", behavior: SB }); flash(p); }
          hideHoverCard();
          return;
        }
        // Gallery prev/next.
        const gnav = e.target.closest && e.target.closest("a.orr-gnav");
        if (gnav) {
          e.preventDefault();
          e.stopPropagation();
          galleryNav(gnav);
          return;
        }
        // Quick filter/tag icons in a tagline.
        const qa = e.target.closest && e.target.closest("a.orr-qa");
        if (qa) {
          e.preventDefault();
          e.stopPropagation();
          const name = qa.dataset.qaName || "";
          if (qa.dataset.qa === "tag") promptTag(name);
          else toggleFilter(qa.dataset.qaKind, name);
          return;
        }
        // Tag-user link (inside a hover card).
        const tagBtn = e.target.closest && e.target.closest(".orr-tagbtn");
        if (tagBtn) {
          e.preventDefault();
          e.stopPropagation();
          promptTag(tagBtn.getAttribute("data-tag-user") || "");
          return;
        }
        // Favorite/filter toggle links (inside a subreddit hover card).
        const favBtn = e.target.closest && e.target.closest(".orr-favbtn");
        if (favBtn) {
          e.preventDefault();
          e.stopPropagation();
          toggleFavoriteSub(favBtn.getAttribute("data-fav-sub") || "");
          return;
        }
        const defSortBtn = e.target.closest && e.target.closest(".orr-defsortbtn");
        if (defSortBtn) {
          e.preventDefault();
          e.stopPropagation();
          setDefaultSort(defSortBtn.getAttribute("data-sub") || "", defSortBtn.getAttribute("data-sort") || "hot", defSortBtn.getAttribute("data-t") || "");
          return;
        }
        const filterBtn = e.target.closest && e.target.closest(".orr-filterbtn");
        if (filterBtn) {
          e.preventDefault();
          e.stopPropagation();
          toggleFilter(filterBtn.getAttribute("data-filter-kind") || "subreddits", filterBtn.getAttribute("data-filter-name") || "");
          return;
        }
        // Old-reddit expando button → toggle the post's inline media/text.
        const expBtn = e.target.closest && e.target.closest(".expando-button");
        if (expBtn) {
          e.preventDefault();
          e.stopPropagation();
          setExpando(expBtn, expBtn.classList.contains("collapsed"));
          return;
        }
        // RES's "show images" at the end of a listing's tabs.
        if (e.target.closest && e.target.closest("a.orr-show-images")) {
          e.preventDefault();
          toggleShowImages();
          return;
        }
        // "load more comments" stub → expand via the morechildren API.
        const moreEl = e.target.closest && e.target.closest("a.orr-more");
        if (moreEl) {
          e.preventDefault();
          e.stopPropagation();
          handleMore(moreEl);
          return;
        }
        // Custom "last N days" top filter → read the input and navigate to ?days=N.
        // "N hidden — show / re-hide" filtered-posts toggle.
        const filtToggle = e.target.closest && e.target.closest(".orr-filtered-toggle");
        if (filtToggle) {
          e.preventDefault();
          e.stopPropagation();
          const stbl = document.getElementById("siteTable");
          if (stbl) { stbl.classList.toggle("orr-reveal-filtered"); updateFilteredBanner(); expandImagesPass(); }
          return;
        }
        // Image lightbox: click an expanded image / gallery image → fullscreen viewer.
        const lbImg = e.target.closest && e.target.closest(".expando img.preview, .orr-gimg, .expando-container img");
        // Skip inline body images (.orr-inline-img) — they keep in-place resize + dblclick-reset.
        if (lbImg && lbImg.tagName === "IMG" && !lbImg.closest("a[href]") && !lbImg.closest(".orr-inline-img") && !lbImg.classList.contains("orr-social-avatar")) {
          e.preventDefault();
          e.stopPropagation();
          const gal = lbImg.closest(".orr-gallery");
          const social = lbImg.closest(".orr-social-media"); // (a Bluesky / Twitter/X post's pictures: renderSocialPost)
          if (social) {
            const imgs = Array.prototype.slice.call(social.querySelectorAll("img.orr-social-img"));
            openLightbox(imgs.map((im) => im.getAttribute("data-orr-full") || im.getAttribute("src")), Math.max(0, imgs.indexOf(lbImg)), imgs.map(imgCaption));
          } else if (gal) {
            const imgs = Array.prototype.slice.call(gal.querySelectorAll(".orr-gimg"));
            openLightbox(imgs.map((im) => im.getAttribute("src")), imgs.indexOf(lbImg), imgs.map(imgCaption));
          } else {
            openLightbox([lbImg.getAttribute("src")], 0);
          }
          return;
        }
        const hoursGo = e.target.closest && e.target.closest("a.orr-hours-go");
        if (hoursGo) {
          e.preventDefault();
          e.stopPropagation();
          submitCustomWindow(hoursGo, "hours");
          return;
        }
        const daysGo = e.target.closest && e.target.closest("a.orr-days-go");
        if (daysGo) {
          e.preventDefault();
          e.stopPropagation();
          submitCustomWindow(daysGo, "days");
          return;
        }
        const a = e.target.closest && e.target.closest("a[href]");
        if (!a) return;
        // Modified / non-left click, or target=_blank → let the browser open a new
        // tab instead of hijacking it into same-tab SPA navigation.
        if (e.ctrlKey || e.metaKey || e.shiftKey || (e.button && e.button !== 0) || a.target === "_blank") return;
        const href = a.getAttribute("href");
        if (!href || href.startsWith("#") || href.startsWith("javascript:")) return;
        let url;
        try {
          url = new URL(href, location.origin);
        } catch (_) {
          return;
        }
        if (url.origin !== location.origin) return; // external link → normal nav
        // Only intercept routes we rebuild; let everything else navigate normally.
        if (!isRebuiltRoute(url)) return;
        e.preventDefault();
        e.stopPropagation();
        // A spot on this same page (a wiki's links to its own headings, written as the page's
        // full address): go there, without loading the page again.
        if (url.hash && url.search === location.search && url.pathname.replace(/\/+$/, "") === location.pathname.replace(/\/+$/, "")) {
          scrollPositions[scrollKey() + location.hash] = window.scrollY; // (for Back: see popstate)
          history.pushState(visitState(), "", location.pathname + location.search + url.hash);
          shownHash = url.hash;
          const t = hashTarget(url.hash);
          if (t) t.scrollIntoView();
          return;
        }
        scrollPositions[scrollKey()] = window.scrollY; // remember where we were
        historyNavKey = null;
        history.pushState(visitState(), "", url.pathname + url.search + url.hash);
        window.scrollTo(0, 0);
        loadPage(url, false);
      },
      true
    );

    // The old-reddit search form → navigate to a search route we rebuild.
    document.addEventListener(
      "submit",
      (e) => {
        if (!active) return;
        const form = e.target;
        if (form && form.classList && form.classList.contains("orr-editor")) { e.preventDefault(); e.stopPropagation(); submitEditor(form); return; }
        if (form && form.classList && form.classList.contains("orr-reportform")) { e.preventDefault(); e.stopPropagation(); submitReport(form); return; }
        if (!form || form.id !== "search") return;
        e.preventDefault();
        e.stopPropagation();
        const input = form.querySelector('input[name="q"]');
        const q = input ? input.value.trim() : "";
        if (!q) return;
        const restrict = form.querySelector('input[name="restrict_sr"]');
        const action = form.getAttribute("action") || "/search";
        const usp = new URLSearchParams();
        usp.set("q", q); // encodes & etc. so queries aren't split
        if (restrict && restrict.checked) usp.set("restrict_sr", "1");
        const target = action + "?" + usp.toString();
        scrollPositions[scrollKey()] = window.scrollY; // so Back restores the listing
        historyNavKey = null;
        history.pushState(visitState(), "", target);
        window.scrollTo(0, 0);
        loadPage(new URL(target, location.origin), false);
      },
      true
    );

    // Enter inside the custom "last N hours/days" inputs submits it.
    document.addEventListener("keydown", (e) => {
      if (!active) return;
      const t = e.target;
      if (e.key !== "Enter" || !t || !t.classList) return;
      if (t.classList.contains("orr-hours-input")) { e.preventDefault(); e.stopPropagation(); submitCustomWindow(t, "hours"); }
      else if (t.classList.contains("orr-days-input")) { e.preventDefault(); e.stopPropagation(); submitCustomWindow(t, "days"); }
    }, true);

    window.addEventListener("popstate", (e) => {
      landedOnEntry(e.state); // (the entry's state as you left it, whatever Reddit's router does next)
      if (!active) return;
      const url = new URL(location.href);
      // Back/Forward between spots on the page that's showing (#… only): no new load, just there.
      if (url.pathname + url.search === shownKey && (url.hash || shownHash) && url.hash !== shownHash) {
        const y = scrollPositions[shownKey + url.hash];
        shownHash = url.hash;
        const t = y == null && hashTarget(url.hash);
        if (t) t.scrollIntoView();
        else window.scrollTo(0, y || 0);
        return;
      }
      if (isRebuiltRoute(url)) {
        pendingScrollRestore = scrollPositions[scrollKey()] != null ? scrollPositions[scrollKey()] : 0;
        historyNavKey = scrollKey(); // put back the pages infinite scroll had added here
        loadPage(url, false);
      }
    });

    wireEnhancements();
  }

  // Reddit Answers is a shadow-DOM app we can't rebuild — so we DON'T touch its
  // content (it keeps working natively) and just add a self-contained old-reddit
  // style top bar for visual consistency. Bar links do full navigations into the
  // rebuilt UI. Uses its own CSS (not the 352KB bundle) so it can't restyle the app.
  function loadAnswers() {
    if (!document.getElementById("orr-answers-css")) {
      const s = document.createElement("style");
      s.id = "orr-answers-css";
      s.textContent =
        "body{padding-top:56px!important}" +
        // Hide Reddit's native left sidebar (the "Join the most real place…" login
        // prompt / new-reddit nav) — we provide navigation via the old-reddit bar.
        "#left-sidebar-container{display:none!important}" +
        "#orr-answers-chrome{position:fixed;top:0;left:0;right:0;z-index:2147483000;font:12px Verdana,Arial,sans-serif}" +
        "#orr-answers-chrome .ac-sr{background:#f0f3fc;border-bottom:1px solid #c7d7e8;padding:2px 8px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}" +
        "#orr-answers-chrome .ac-sr a{color:#369;text-decoration:none;margin-right:9px}" +
        "#orr-answers-chrome .ac-sr .sep{color:#aaa;margin-right:9px}" +
        "#orr-answers-chrome .ac-hd{background:#cee3f8;border-bottom:1px solid #5f99cf;padding:5px 12px;display:flex;align-items:center;gap:12px}" +
        "#orr-answers-chrome .ac-logo{font:italic bold 22px Arial;color:#ff4500;text-decoration:none;letter-spacing:-1px}" +
        "#orr-answers-chrome .ac-page{color:#369;font-weight:bold}" +
        "#orr-answers-chrome .ac-search{margin-left:auto}" +
        "#orr-answers-chrome .ac-search input{border:1px solid #5f99cf;padding:3px 6px;width:220px;font-size:12px}" +
        "#orr-answers-chrome.ac-night .ac-sr{background:#20303f;border-color:#14202b}" +
        "#orr-answers-chrome.ac-night .ac-sr a{color:#cfe0f0}" +
        "#orr-answers-chrome.ac-night .ac-hd{background:#223244;border-color:#14202b}" +
        "#orr-answers-chrome.ac-night .ac-search input{background:#111;color:#d7dadc;border-color:#474748}";
      (document.head || document.documentElement).appendChild(s);
    }
    const build = () => {
      if (!document.body || document.getElementById("orr-answers-chrome")) return;
      const bar = document.createElement("div");
      bar.id = "orr-answers-chrome";
      bar.setAttribute("role", "navigation");
      bar.setAttribute("aria-label", "old reddit");
      if (nightModeOn) bar.classList.add("ac-night");
      const subs = ["AskReddit", "funny", "pics", "gaming", "worldnews", "videos", "science"];
      bar.innerHTML =
        '<div class="ac-sr"><a href="/">reddit</a><span class="sep">|</span>' +
        '<a href="/">front</a><a href="/r/all/">all</a><a href="/r/popular/">popular</a><span class="sep">-</span>' +
        subs.map((s) => '<a href="/r/' + s + '/">' + s + "</a>").join("") +
        "</div>" +
        '<div class="ac-hd"><a class="ac-logo" href="/">reddit</a><span class="ac-page">answers</span>' +
        '<form class="ac-search" action="/search" method="get"><input name="q" placeholder="search" aria-label="search reddit"></form></div>';
      document.body.insertBefore(bar, document.body.firstChild);
    };
    if (document.body) build();
    else document.addEventListener("DOMContentLoaded", build, { once: true });
  }

  // ---- a Reddit picture opened as a page ----
  // i.redd.it / preview.redd.it answer a page load of a picture (the lightbox's "open
  // image ↗", an image post's title, the browser's "Open Image in New Tab") by sending the
  // browser to www.reddit.com/media?url=<the picture>, and Reddit's page there then turns
  // itself into the post: the picture never showed (2026-11-19, r/GTA's map). Old reddit
  // opened the picture, so here the add-on shows just that, the way the browser shows one:
  // centered on a dark page, fitted to the window, a click for full size and back. The
  // address stays the /media one (Reddit's switch to the post is undone), so reloading,
  // copying the address and Back all keep working.
  const MEDIA_CSS =
    "html.orr-media{height:100%;background:#222;}" +
    "html.orr-media body{margin:0;min-height:100%;display:flex;background:#222;}" +
    // (auto margins, not flex centering: a full-size picture can then scroll to every edge)
    "#orr-media-img{display:block;margin:auto;max-width:100vw;max-height:100vh;cursor:zoom-in;}" +
    "html.orr-media-fits #orr-media-img, video#orr-media-img{cursor:auto;}" +
    "html.orr-media-full #orr-media-img{max-width:none;max-height:none;cursor:zoom-out;}" +
    ".orr-media-error{margin:auto;color:#ccc;font:14px verdana,arial,sans-serif;}" +
    "html.orr-rebuilt #credential_picker_container, html.orr-rebuilt #credential_picker_iframe{display:none !important;}";
  function keepMediaUrl() {
    if (mediaHref && location.href !== mediaHref) {
      try { history.replaceState(history.state, "", mediaHref); } catch (e) { /* ignore */ }
    }
  }
  function showMediaPage(src, href) {
    active = true;
    mediaHref = href;
    const root = document.documentElement;
    const u = new URL(src);
    const video = /\.mp4$/i.test(u.pathname) || u.searchParams.get("format") === "mp4";
    const media = document.createElement(video ? "video" : "img");
    media.id = "orr-media-img";
    if (video) {
      media.controls = media.loop = media.muted = media.autoplay = true;
      media.setAttribute("playsinline", "");
    } else media.alt = "";
    const fresh = document.createElement("body");
    fresh.appendChild(media);
    if (document.body) root.replaceChild(fresh, document.body);
    else {
      root.appendChild(fresh);
      dropLateBodies();
    }
    root.classList.add("orr-rebuilt", "orr-media");
    purgeNativeCss();
    if (!document.getElementById("orr-media-css")) {
      const st = document.createElement("style");
      st.id = "orr-media-css";
      st.textContent = MEDIA_CSS;
      (document.head || root).appendChild(st);
    }
    let name = u.pathname.split("/").pop() || "image";
    try { name = decodeURIComponent(name); } catch (e) { /* keep it as it is */ }
    document.title = name;
    // a picture that fits the window shows at its own size (no zoom to offer)
    const fit = () => root.classList.toggle("orr-media-fits",
      !video && media.naturalWidth <= window.innerWidth && media.naturalHeight <= window.innerHeight);
    if (!video) {
      media.addEventListener("load", () => {
        document.title = `${name} (${media.naturalWidth} × ${media.naturalHeight})`;
        fit();
      });
      window.addEventListener("resize", fit);
      media.addEventListener("click", (e) => {
        if (root.classList.contains("orr-media-fits")) return;
        if (root.classList.contains("orr-media-full")) { root.classList.remove("orr-media-full"); return; }
        // full size, with the spot you clicked staying under the pointer
        const r = media.getBoundingClientRect();
        const fx = (e.clientX - r.left) / r.width, fy = (e.clientY - r.top) / r.height;
        root.classList.add("orr-media-full");
        const f = media.getBoundingClientRect();
        window.scrollTo(window.scrollX + f.left + fx * f.width - e.clientX, window.scrollY + f.top + fy * f.height - e.clientY);
      });
    }
    // A picture that doesn't load says so — after a moment: the first page Reddit sends is
    // often its quick browser check, which won't load outside pictures and moves on to the
    // real page by itself.
    media.addEventListener("error", () => setTimeout(() => {
      if (!media.isConnected) return;
      const p = document.createElement("p");
      p.className = "orr-media-error";
      p.textContent = "The picture couldn't be loaded.";
      media.replaceWith(p);
    }, 2500));
    media.src = src;
    unhideGuard();
    keepMediaUrl();
    document.addEventListener("DOMContentLoaded", keepMediaUrl, { once: true });
    window.addEventListener("load", keepMediaUrl, { once: true });
  }

  // ---- a Reddit video opened as a page ----
  // v.redd.it/<id> used to send the browser on to the video's post, which is where old
  // reddit's video titles led. Now it sends it to www.reddit.com/video/<id>, and Reddit
  // refuses that page logged out: "You've been blocked by network security" (2026-12-15, an
  // r/mexico video). Reddit's own /media page for the video still names its post (its
  // "View post" bar), so the add-on looks the post up there and opens it, rebuilt, video
  // and all. When no post turns up, Reddit's page stays.
  async function videoPostPath(id) {
    const res = await redditFetch(location.origin + "/media?url=" + encodeURIComponent("https://v.redd.it/" + id),
      { credentials: "include", headers: { Accept: HTML_ACCEPT } });
    if (!res.ok) {
      const err = new Error("HTTP " + res.status);
      err.status = res.status;
      throw err;
    }
    const doc = parseHtmlDoc(await res.text());
    const el = doc.querySelector("post-bottom-bar[permalink], shreddit-post[permalink]");
    if (!el) return null;
    let u;
    try { u = new URL(el.getAttribute("permalink"), location.origin); } catch (e) { return null; }
    return u.origin === location.origin && ORR.isCommentsRoute(u) ? u.pathname : null;
  }
  async function openVideoPost(id) {
    let path = null, err = null;
    try { path = await videoPostPath(id); } catch (e) { err = e; }
    if (path) location.replace(path);
    else fallBack(err ? "couldn't look up the video's post" : "found no post for the video " + id, err);
  }

  // Reddit's browser check leaves its answer in the address (?solution=…&js_challenge=1&
  // jsc_token=…&jsc_orig_r=; Reddit's own page keeps it too), so copying the address of a
  // page that had been checked copied that along. Reddit's server has read it by now: on a
  // page the add-on shows, the address goes back to the page's own. (Reddit's router, still
  // running under the page, isn't told: it would fetch the page again.)
  function dropChallenge() {
    const clean = ORR.withoutChallenge(new URL(location.href));
    if (!clean) return;
    ownAddressFix = true;
    try { history.replaceState(history.state, "", clean); } catch (e) { /* ignore */ }
    ownAddressFix = false;
  }

  async function start() {
    // "Watch on Reddit" escape hatch: a #orr-native link (see showVideoFallback)
    // asks the extension to stand down for this load so Reddit's own player — the
    // only thing that can play a locked-down v.redd.it video — takes over.
    if (location.hash === "#orr-native") return;
    // (read now, at document_start: Reddit's page moves its address to the post as it loads)
    const mediaSrc = ORR.mediaImageUrl(new URL(location.href));
    const videoId = ORR.videoPageId(new URL(location.href)); // (a Reddit video opened as a page)
    // Hide the page SYNCHRONOUSLY at document_start (before the async prefs read),
    // on a route we're going to rebuild — otherwise new Reddit flashes through
    // during the storage reads. Every early-return below must unhide.
    let preSupported = false;
    try {
      const preUrl = new URL(location.href);
      preSupported = !!mediaSrc || !!videoId || isRebuiltRoute(preUrl);
      if (preSupported) hideGuard();
    } catch (e) { /* ignore */ }
    let prefs;
    try {
      prefs = await ORR.getPrefs();
    } catch (e) {
      unhideGuard();
      return;
    }
    if (!prefs.enabled) { unhideGuard(); return; } // extension off → leave new Reddit alone
    try { softVideoAlways = ((await api.storage.local.get("softVideo")) || {}).softVideo === "always"; } catch (e) { /* not set */ }
    watchVideoFailures(); // (a browser without H.264: the add-on's own video player)
    // (its address without the extras Reddit's browser check adds to it)
    if (mediaSrc) { showMediaPage(mediaSrc, location.origin + "/media?url=" + encodeURIComponent(mediaSrc)); return; }
    if (videoId) { openVideoPost(videoId); return; }
    infiniteOn = prefs.infiniteScroll !== false;
    infiniteCommentsOn = prefs.infiniteComments !== false;
    nightModeOn = prefs.nightMode !== false;
    orrVideoMuted = prefs.videoMuted === true;
    videoLoopOn = prefs.videoLoop === true;
    hoverPreviewOn = prefs.hoverPreview !== false;
    expandImagesOn = prefs.expandImages === true;
    autoplayOn = prefs.autoplayMedia === true;
    hideReadOn = prefs.hideRead === true;
    hideSeenOn = prefs.hideSeen === true;
    plainSearchTermsOn = prefs.removeSearchLinks !== false;
    autoCollapseBotsOn = prefs.autoCollapseBots === true;
    foldReadCommentsOn = prefs.foldReadComments === true;
    keepReadOn = prefs.keepReadData === true;
    trackRecentSubsOn = prefs.trackRecentSubs !== false;
    nightAutoOn = prefs.nightAuto === true;
    applyBodyFlags(prefs);
    applyNightSchedule(); // may override nightModeOn based on time of day
    try {
      dataCache = await loadData(); // (with this browser session's records)
    } catch (e) {
      /* keep defaults */
    }
    // Tracking off → keep no recent-sub list at all (one collected earlier would
    // otherwise linger in storage and in settings exports).
    if (!trackRecentSubsOn && (dataCache.recentSubs || []).length) forgetRecords("recentSubs");
    settleReadRecords(); // (kept read records with "Keep read threads and subreddit visits" off: into the session's memory)
    const _ui = dataCache.ui || {};
    videoSpeed = typeof _ui.videoSpeed === "number" ? _ui.videoSpeed : 1;
    videoVolume = typeof _ui.videoVolume === "number" ? _ui.videoVolume : null;
    applyLayoutVars(_ui); // content width / font size sliders
    try { // restore a recent rate-limit cooldown so a reload doesn't immediately hammer Reddit
      const rls = sessionAtStart; // (rl429 / rl429site: kept for this browser session only)
      ["api", "site"].forEach((side) => {
        const v = rls[RL_KEYS[side]];
        if (!v || !(nowMsNow() - v.at < RL_DECAY)) return;
        const s = rlState[side];
        s.last429 = v.at;
        rlLast429 = Math.max(rlLast429, v.at);
        s.gap = Math.min(v.gap || 0, RL_CAP);
        s.nextAt = nowMsNow() + Math.min(s.gap, 5000); // brief hold on that side's first post-reload call
        if (v.until > nowMsNow()) { s.left = 0; s.resetAt = v.until; } // (still out: pages go by HTML at once)
      });
    } catch (e) {}
    if (isRebuiltRoute(new URL(location.href))) dropChallenge();
    const url = new URL(location.href);
    watchNativeNavigation();
    if (ORR.isAnswersRoute && ORR.isAnswersRoute(url)) {
      unhideGuard();
      loadAnswers(); // frame Reddit Answers in old-reddit chrome; leave the app itself
      return;
    }
    if (!isRebuiltRoute(url)) {
      unhideGuard();
      return; // unsupported route → leave it to new Reddit
    }
    try { history.scrollRestoration = "manual"; } catch (e) {} // we restore scroll ourselves
    wireNav();
    showSkeleton(); // visible placeholder while the first page loads
    fetchMe(); // prime the identity so the header usually renders logged-in on first paint
    loadPage(url, true);
  }

  // React to setting changes live.
  try {
    api.storage.onChanged.addListener((changes, area) => {
      // settings/filters live in sync, big blobs in local — react to either.
      if (changes.infiniteScroll) infiniteOn = changes.infiniteScroll.newValue !== false;
      if (changes.infiniteComments) {
        infiniteCommentsOn = changes.infiniteComments.newValue !== false;
        if (active) { if (infiniteCommentsOn) observeMores(); else stopAutoMores(); }
      }
      if (changes.videoMuted && active) {
        const m = changes.videoMuted.newValue === true;
        if (m !== orrVideoMuted) {
          orrVideoMuted = m;
          document.querySelectorAll("video.reddit-video").forEach((v) => applyVideoMuted(v, orrVideoMuted));
          paintMuteAllBtn();
        }
      }
      if (changes.nightMode) {
        nightModeOn = changes.nightMode.newValue !== false;
        if (active && !nightAutoOn) applyNight();
      }
      if (changes.videoLoop && active) {
        videoLoopOn = changes.videoLoop.newValue === true;
        document.querySelectorAll(".orr-video-wrap video, video.orr-directvideo").forEach((v) => { v.loop = videoLoopOn; if (v._orrPaintLoop) v._orrPaintLoop(); });
      }
      if (changes.hoverPreview) { hoverPreviewOn = changes.hoverPreview.newValue !== false; if (!hoverPreviewOn) hideHoverImg(); }
      if (changes.removeSearchLinks && active) { plainSearchTermsOn = changes.removeSearchLinks.newValue !== false; plainSearchTerms(document); }
      if (changes.ui && active) {
        const u = changes.ui.newValue || {};
        dataCache.ui = u;
        videoSpeed = typeof u.videoSpeed === "number" ? u.videoSpeed : 1;
        videoVolume = typeof u.videoVolume === "number" ? u.videoVolume : null;
        applyLayoutVars(u);
      }
      if (changes.keepReadData) keepReadOn = changes.keepReadData.newValue === true; // where new read records go
      if (changes.keepReadData || changes.orrReadsMoved) rereadReadRecords(); // switched, or the Options page moved/cleared them
      // New issue-#6 toggles: apply live where cheap (a reload also works).
      if (active && (changes.autoplayMedia || changes.hideRead || changes.hideSeen || changes.autoCollapseBots ||
                     changes.compactView || changes.nightAuto || changes.highContrast || changes.dyslexiaFont ||
                     changes.fixedThumbnails || changes.expandImages || changes.foldReadComments || changes.trackRecentSubs ||
                     changes.subredditStyle)) {
        ORR.getPrefs().then((p) => {
          autoplayOn = p.autoplayMedia === true;
          hideReadOn = p.hideRead === true;
          hideSeenOn = p.hideSeen === true;
          autoCollapseBotsOn = p.autoCollapseBots === true;
          nightAutoOn = p.nightAuto === true;
          trackRecentSubsOn = p.trackRecentSubs !== false;
          applyBodyFlags(p); // includes fixedThumbnails
          applyNightSchedule();
          applyNight();
          applyFilters(document); // hideRead / hideSeen / re-filter
          if (changes.hideSeen) watchSeen(document);
          if (changes.expandImages) { expandImagesOn = p.expandImages === true; if (document.getElementById("orr-show-images") && showImagesActive !== expandImagesOn) toggleShowImages(); }
          if (changes.foldReadComments) { foldReadCommentsOn = p.foldReadComments === true; if (foldReadCommentsOn) applyReadFolding(); else unfoldReadComments(); }
          if (changes.trackRecentSubs) {
            if (!trackRecentSubsOn) dataCache.recentSubs = [];
            patchSrBar();
          }
          // Turning autoplay on only started observing posts rendered AFTER that
          // point (e.g. the next infinite-scroll batch) — sweep what's already
          // on the page too, instead of waiting for more to load in.
          if (changes.autoplayMedia && autoplayOn) autoplayMedia(document);
        });
      }
      if ((changes.filters || changes.favoriteSubs || changes.userTags || changes.threadVisits ||
           changes.subPrefs || changes.keyBindings || changes.userVotes || changes.savedPosts) && active) {
        loadData().then((d) => {
          dataCache = d;
          if (changes.threadVisits) markThreadNew(document); // refresh "N new" badges + orr-has-new
          if (changes.savedPosts) paintLocalSaved(document); // (saved or unsaved in another tab)
          applyFilters(document);
          patchSrBar();
          document.querySelectorAll("a.author[data-orr-tagged]").forEach((a) => delete a.dataset.orrTagged);
          document.querySelectorAll(".orr-usertag").forEach((s) => s.remove());
          patchTags(document);
          applySubPrefs(); // reflect changed per-sub night/auto-expand (keyBindings picked up on next keypress)
        });
      }
      if (changes.enabled) {
        if (changes.enabled.newValue === false && active) location.reload();
        else if (!active) start();
      }
    });
  } catch (e) {
    /* ignore */
  }

  start();
})();
