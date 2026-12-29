"use strict";

// Shared prefs + route parsing. Loaded by the settings UI (settings.js) and by
// the content scripts (restyle.js skinner, rebuild.js frontend-rebuilder).
//
// Two features, layered:
//   enabled  — the CSS "skin" (restyle.js) repaints new Reddit in place.
//   rebuild  — experimental: on listing routes, rebuild.js throws away new
//              Reddit's DOM and renders old Reddit's real frontend from the JSON
//              API. On routes rebuild doesn't handle, the skin still applies.

(function () {
  const api = typeof browser !== "undefined" ? browser : chrome;

  // Rebuild is now the only mode.
  const DEFAULTS = Object.freeze({
    enabled: true, infiniteScroll: true, infiniteComments: true, nightMode: false, redirect: true, videoMuted: true,
    autoplayMedia: false, hideRead: false, autoCollapseBots: false,
    compactView: false, nightAuto: false, highContrast: false, dyslexiaFont: false,
    videoLoop: false, hoverPreview: true, expandImages: false, fixedThumbnails: false,
    foldReadComments: false, trackRecentSubs: true, subredditStyle: true, keepReadData: false, hideSeen: false,
    removeSearchLinks: true,
  });
  const BOOL_PREFS = [
    "enabled", "infiniteScroll", "infiniteComments", "nightMode", "redirect", "videoMuted",
    "autoplayMedia", "hideRead", "autoCollapseBots",
    "compactView", "nightAuto", "highContrast", "dyslexiaFont", "videoLoop", "hoverPreview",
    "expandImages", "fixedThumbnails", "foldReadComments", "trackRecentSubs", "subredditStyle", "keepReadData", "hideSeen",
    "removeSearchLinks",
  ];

  const SORTS_SUB = ["hot", "new", "rising", "controversial", "top"];
  const SORTS_FRONT = ["hot", "new", "rising", "controversial", "top", "best"];

  // Small settings + filter lists follow the user across devices via storage.sync.
  // userTags and the large per-device blobs stay in storage.local — userTags can
  // grow past storage.sync's ~8KB/item quota, and a quota failure must not risk
  // leaving a stale copy in sync that getData would then prefer.
  // keepReadData isn't synced: it's about what this device keeps on its disk. (Switched off on
  // one computer, another one would otherwise go on keeping what it had.)
  const SYNC_KEYS = BOOL_PREFS.filter((k) => k !== "keepReadData").concat(["filters", "favoriteSubs"]);

  function syncArea() {
    return api.storage && api.storage.sync ? api.storage.sync : api.storage.local;
  }
  async function areaGet(area, keys) {
    try {
      return await area.get(keys);
    } catch (e) {
      return {};
    }
  }

  async function getPrefs() {
    const keysToGet = ["mode"].concat(BOOL_PREFS);
    const sync = await areaGet(syncArea(), keysToGet);
    const local = await areaGet(api.storage.local, keysToGet);
    // Per-key merge: sync wins where set, local fills the rest. (An all-or-nothing
    // fallback would orphan pre-migration local settings once ANY one key is synced.)
    const stored = {};
    keysToGet.forEach((k) => { stored[k] = sync[k] !== undefined ? sync[k] : local[k]; });
    let enabled = stored.enabled;
    if (enabled === undefined) enabled = stored.mode === "off" ? false : true;
    const out = { enabled: enabled !== false };
    // Each toggle uses its DEFAULTS value when unset (default-on prefs check !== false).
    BOOL_PREFS.forEach((k) => {
      if (k === "enabled") return;
      out[k] = DEFAULTS[k] ? stored[k] !== false : stored[k] === true;
    });
    return out;
  }

  // Larger data blobs (kept out of getPrefs). All default to empty.
  async function getData() {
    const s = await areaGet(syncArea(), { filters: null, favoriteSubs: null });
    const l = await areaGet(api.storage.local, {
      filters: null, favoriteSubs: null, userTags: null, threadVisits: null, visitedPosts: null, subVisits: null, seenPosts: null, collapsedComments: null,
      commentSorts: null, recentSubs: null, subPrefs: null, keyBindings: null, ui: null, userVotes: null, savedPosts: null,
    });
    return {
      filters: s.filters || l.filters || { subreddits: [], users: [], domains: [], keywords: [], flairs: [], highlights: [] },
      favoriteSubs: s.favoriteSubs || l.favoriteSubs || [], // dual-read (sync-quota fallback writes to local)
      userTags: l.userTags || {},
      threadVisits: l.threadVisits || {},
      visitedPosts: l.visitedPosts || {},
      subVisits: l.subVisits || {},     // sub(lowercase) -> when its listing was last shown (unix s)
      seenPosts: l.seenPosts || {},     // t3 -> when it was first on screen in a listing (unix s): "Hide posts you've seen"
      collapsedComments: l.collapsedComments || {},
      commentSorts: l.commentSorts || {},
      recentSubs: l.recentSubs || [],
      subPrefs: l.subPrefs || {},       // per-subreddit overrides: sub -> {night,sort,t,autoExpand}
      keyBindings: l.keyBindings || {}, // action -> key (overrides defaults)
      ui: l.ui || {},                   // numeric UI prefs: {contentWidth,fontSize,videoSpeed,videoVolume}
      userVotes: l.userVotes || {},     // your net votes per user (RES "vote weight"): name(lowercase) -> net
      savedPosts: l.savedPosts || {},   // threads saved logged out, until unsaved: t3 -> {at, title, sr, permalink, p, c, n, …} (rebuild.js)
    };
  }

  async function setPrefs(patch) {
    const syncPatch = {}, localPatch = {};
    Object.keys(patch).forEach((k) => {
      if (SYNC_KEYS.indexOf(k) >= 0) syncPatch[k] = patch[k];
      else localPatch[k] = patch[k];
    });
    const jobs = [];
    if (Object.keys(syncPatch).length) {
      const keys = Object.keys(syncPatch);
      // On a sync failure (e.g. quota) fall back to local, but first drop the keys
      // from sync so a stale sync copy can't shadow the local one in getData/getPrefs.
      jobs.push(
        Promise.resolve(syncArea().set(syncPatch)).catch(() =>
          Promise.resolve(syncArea().remove(keys)).catch(() => {}).then(() => api.storage.local.set(syncPatch))
        )
      );
    }
    if (Object.keys(localPatch).length) jobs.push(api.storage.local.set(localPatch));
    await Promise.all(jobs);
  }

  // Returns a route descriptor for listing pages the rebuilder supports, else null.
  // Accepts a URL, a {pathname}, or a pathname string.
  function isListingRoute(loc) {
    const pathname = loc && loc.pathname != null ? loc.pathname : String(loc || "");
    const segs = pathname.split("/").filter(Boolean);

    // "best" is the front page's default, like Reddit's own (old Reddit too, since 2018).
    if (segs.length === 0) return { scope: "front", sub: null, sort: "best", basePath: "/best", homeBase: "" };
    if (segs.length === 1 && SORTS_FRONT.includes(segs[0]))
      return { scope: "front", sub: null, sort: segs[0], basePath: "/" + segs[0], homeBase: "" };
    // custom multireddit: /user/{owner}/m/{name}[/{sort}]  (or /u/ alias)
    if ((segs[0] === "user" || segs[0] === "u") && segs[2] === "m" && segs[3]) {
      const home = "/user/" + segs[1] + "/m/" + segs[3];
      if (segs.length === 4)
        return { scope: "multi", sub: segs[3], owner: segs[1], sort: "hot", basePath: home, homeBase: home };
      if (segs.length === 5 && SORTS_SUB.includes(segs[4]))
        return { scope: "multi", sub: segs[3], owner: segs[1], sort: segs[4], basePath: home + "/" + segs[4], homeBase: home };
    }
    if (segs[0] === "r" && segs.length === 2)
      return { scope: "sub", sub: segs[1], sort: "hot", basePath: "/r/" + segs[1], homeBase: "/r/" + segs[1], combined: segs[1].indexOf("+") >= 0 };
    // r/all/best: logged out, "all" is Reddit's front feed, which has "best" (see rebuild.js fetchListingHtml)
    if (segs[0] === "r" && segs.length === 3 && (SORTS_SUB.includes(segs[2]) || (segs[2] === "best" && segs[1].toLowerCase() === "all")))
      return { scope: "sub", sub: segs[1], sort: segs[2], basePath: "/r/" + segs[1] + "/" + segs[2], homeBase: "/r/" + segs[1], combined: segs[1].indexOf("+") >= 0 };
    return null; // user pages, search, etc.
  }

  // Reddit's non-content wiki endpoints — leave these to native Reddit.
  const WIKI_RESERVED = ["pages", "revisions", "edit", "settings", "create", "discussions", "config"];
  // Wiki content pages: /r/{sub}/wiki/{page…} or /wiki/{page…}. Rendered old-reddit style.
  function isWikiRoute(loc) {
    const pathname = loc && loc.pathname != null ? loc.pathname : String(loc || "");
    const segs = pathname.split("/").filter(Boolean);
    if (segs[0] === "r" && segs[2] === "wiki") {
      if (segs[3] && WIKI_RESERVED.indexOf(segs[3]) >= 0) return null;
      return { scope: "wiki", sub: segs[1], page: segs.slice(3).join("/") || "index", basePath: pathname };
    }
    if (segs[0] === "wiki") {
      if (segs[1] && WIKI_RESERVED.indexOf(segs[1]) >= 0) return null;
      return { scope: "wiki", sub: null, page: segs.slice(1).join("/") || "index", basePath: pathname };
    }
    return null;
  }

  // Returns a comments-route descriptor for a post permalink, else null.
  //   /r/{sub}/comments/{id}/{slug}/[{commentId}]/  or  /comments/{id}/...
  function isCommentsRoute(loc) {
    const pathname = loc && loc.pathname != null ? loc.pathname : String(loc || "");
    const segs = pathname.split("/").filter(Boolean);
    if (segs[0] === "r" && segs[2] === "comments" && segs[3])
      return { scope: "comments", sub: segs[1], postId: segs[3], commentId: segs[5] || null, permalink: pathname };
    if (segs[0] === "comments" && segs[1])
      return { scope: "comments", sub: null, postId: segs[1], commentId: segs[3] || null, permalink: pathname };
    return null;
  }

  // "gilded" is intentionally omitted — Reddit's JSON API 404s it for other users
  // (issue #25), so a /user/<name>/gilded path falls back to "overview" here rather
  // than rendering an error page, and the gilded tab isn't offered (see USER_TABS).
  const USER_SECTIONS = ["overview", "submitted", "comments", "upvoted", "downvoted", "hidden", "saved"];

  // Returns a user-profile route descriptor, else null.
  //   /user/{name}[/{section}]/  (or the /u/ alias)
  function isUserRoute(loc) {
    const pathname = loc && loc.pathname != null ? loc.pathname : String(loc || "");
    const segs = pathname.split("/").filter(Boolean);
    if ((segs[0] === "user" || segs[0] === "u") && segs[1]) {
      let section = segs[2] || "overview";
      if (!USER_SECTIONS.includes(section)) section = "overview";
      return {
        scope: "user",
        name: segs[1],
        section,
        basePath: "/user/" + segs[1] + (section === "overview" ? "" : "/" + section),
      };
    }
    return null;
  }

  // Your inbox (logged in): /message/{inbox,unread,messages,comments,selfreply,mentions,sent}/.
  // (A single message thread, compose and modmail stay native.)
  const MESSAGE_BOXES = ["inbox", "unread", "messages", "comments", "selfreply", "mentions", "sent"];
  function isMessageRoute(loc) {
    const pathname = loc && loc.pathname != null ? loc.pathname : String(loc || "");
    const segs = pathname.split("/").filter(Boolean);
    if (segs[0] === "message" && segs.length === 2 && MESSAGE_BOXES.includes(segs[1]))
      return { scope: "message", where: segs[1], basePath: "/message/" + segs[1] };
    return null;
  }

  // The add-on's own "read" page (not a Reddit page; new Reddit answers it with its "page not
  // found"): threads you read lately that have new comments since.
  // Also a subreddit's own ("read" beside its sort tabs): /r/<sub>/read/ — its threads only.
  function isReadRoute(loc) {
    const pathname = loc && loc.pathname != null ? loc.pathname : String(loc || "");
    if (/^\/read\/?$/.test(pathname)) return { scope: "read", basePath: "/read" };
    const m = /^\/r\/([A-Za-z0-9_]+)\/read\/?$/.exec(pathname);
    return m && !/^(all|popular)$/i.test(m[1]) ? { scope: "read", sub: m[1], basePath: "/r/" + m[1] + "/read", homeBase: "/r/" + m[1] } : null;
  }
  // The add-on's own "saved" page, logged out (logged in it's your profile's saved tab): the
  // threads you saved, kept until you unsave them.
  function isSavedRoute(loc) {
    const pathname = loc && loc.pathname != null ? loc.pathname : String(loc || "");
    return /^\/saved\/?$/.test(pathname) ? { scope: "saved", basePath: "/saved" } : null;
  }

  // Reddit Answers (/answers/…) — not an old-reddit feature and not rebuildable
  // (it's a shadow-DOM app), but we frame it in an old-reddit-style top bar.
  function isAnswersRoute(loc) {
    const pathname = loc && loc.pathname != null ? loc.pathname : String(loc || "");
    const segs = pathname.split("/").filter(Boolean);
    return segs[0] === "answers" ? { scope: "answers" } : null;
  }

  // /search  or  /r/{sub}/search  (query params read at load time from the URL)
  function isSearchRoute(loc) {
    const pathname = loc && loc.pathname != null ? loc.pathname : String(loc || "");
    const segs = pathname.split("/").filter(Boolean);
    if (segs.length === 1 && segs[0] === "search") return { scope: "search", sub: null, basePath: "/search" };
    if (segs[0] === "r" && segs[2] === "search" && segs.length === 3)
      return { scope: "search", sub: segs[1], basePath: "/r/" + segs[1] + "/search" };
    return null;
  }

  // /media?url=<picture>: where Reddit's picture hosts send a browser that opens one of
  // their pictures as a page (the lightbox's "open image", an image post's title, "Open
  // Image in New Tab") — Reddit's page there then turns into the post. The picture asked
  // for, when it's an https address on one of those hosts (nothing else is shown there).
  const MEDIA_HOSTS = ["i.redd.it", "preview.redd.it", "external-preview.redd.it"];
  function mediaImageUrl(loc) {
    if (!loc || loc.pathname !== "/media" || !loc.searchParams) return null;
    let u;
    try { u = new URL(loc.searchParams.get("url") || ""); } catch (e) { return null; }
    return u.protocol === "https:" && MEDIA_HOSTS.includes(u.hostname) && !u.username && !u.password ? u.href : null;
  }

  // www.reddit.com/video/<id>: where v.redd.it/<id> sends a browser that opens a Reddit video
  // as a page (a video post's link, a link to one in a comment or elsewhere). It used to send
  // it to the video's post; since late 2026 it's this page, which Reddit refuses logged out
  // ("blocked by network security"). The video's id.
  function videoPageId(loc) {
    const m = loc && /^\/video\/([A-Za-z0-9]{5,30})\/?$/.exec(loc.pathname || "");
    return m ? m[1] : null;
  }

  // Reddit's quick browser check (a first visit, and now and then after) sends the browser
  // on to the page again with its answer in the address — ?solution=…&js_challenge=1&
  // jsc_token=…&jsc_orig_r= — and Reddit's page leaves it there, so a copied link carried
  // it along. The address without them (path, the page's own query, hash), or null when
  // there's nothing to take out.
  const CHALLENGE_PARAMS = ["solution", "js_challenge", "jsc_token", "jsc_orig_r"];
  function withoutChallenge(loc) {
    if (!loc || !loc.searchParams || !loc.searchParams.has("js_challenge") || !loc.searchParams.has("jsc_token")) return null;
    const q = new URLSearchParams(loc.search);
    CHALLENGE_PARAMS.forEach((k) => q.delete(k));
    const s = q.toString();
    return loc.pathname + (s ? "?" + s : "") + (loc.hash || "");
  }

  globalThis.ORR = {
    api, DEFAULTS, SORTS_SUB, SORTS_FRONT, USER_SECTIONS,
    getPrefs, setPrefs, getData, isListingRoute, isCommentsRoute, isUserRoute, isSearchRoute, isAnswersRoute, isWikiRoute,
    isMessageRoute, isReadRoute, isSavedRoute, mediaImageUrl, videoPageId, withoutChallenge,
  };
})();
