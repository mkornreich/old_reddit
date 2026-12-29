# Classic Layout for Reddit

**[▶ Install for Firefox (addons.mozilla.org)](https://addons.mozilla.org/addon/68acaf9111064d669ba0/)** &nbsp;·&nbsp; **[▶ Install for Edge (Microsoft Store)](https://microsoftedge.microsoft.com/addons/detail/classic-layout-for-reddit/jpccopdjifaoidblbnhaeobelcldnoop)** &nbsp;·&nbsp; Chrome/Brave/Opera: [load unpacked](#install-on-chrome-brave-and-opera)

A browser extension — **Firefox and Chrome / Chromium (Edge, Brave,
Opera)** — that **rebuilds Reddit's frontend into old Reddit**. It fetches each page
from Reddit's JSON API and renders old Reddit's *real* archived HTML + CSS, then
layers on RES-style power features.

What it does:

- **Old Reddit, rebuilt** — subreddit & front-page **listings**, **comment
  threads**, **user profiles**, and **search**, in old Reddit's genuine 2019 HTML +
  CSS (from the Wayback archive) fed by the live JSON API. Full header (your
  karma/mail, subreddit bar), the subreddit's own old **sidebar**, the **search
  box**, sort tabs, and the **time filter**.
- **Subreddit styles** *(on by default)* — each subreddit's own old-Reddit theme: its
  stylesheet, header image, and its settings (thumbnails off, flair before the title),
  as old Reddit showed them. Off in night mode and high contrast; a switch in Options.
- **Inline expandos** — click `[+]` to reveal a post's image / video / gallery /
  self-text; galleries have prev/next.
- **Show images** — RES's **show images** link after a listing's sort tabs opens every
  picture and gallery post's preview at once (and those infinite scroll adds), so you can
  just scroll; it's shown selected while on, and a second click closes them. Come Back from a
  thread and they're as you left them. A page with no pictures doesn't have it. **Show all
  images** in Options makes every listing start with it on.
- **Infinite scroll** *(on by default)* — RES "never-ending reddit".
- **Infinite scroll for comments** *(on by default)* — a thread's "load more comments"
  load by themselves just below the screen as you read, so nothing you're reading moves.
  A thread opens with the replies on its first screen already in (the comments wait a
  moment for them). Turn it off in the popup or Options to click each one, as on old Reddit.
- **Keyboard navigation** — `j`/`k` move, `o`/Enter open, `x` expand.
- **Collapse comments** — `[–]` on any comment, or click the line along a comment's
  left side (it lights up under the pointer) to fold it with its replies — the comment
  stays on screen. **collapse all** next to *sorted by* (or `[`) folds every comment to
  one line with its "(N children)". Comments new since your last visit are flagged.
- **Night mode** — dark theme (off by default, toggle in the popup).
- **Filters** — hide posts by subreddit / user / domain / title keyword (Options).
- **Hide posts you've seen** *(Options, off by default)* — a listing leaves out the posts
  you saw in it (or any listing) on an earlier visit, so checking a subreddit each day shows
  what's new; a post you opened that has new comments stays. With **Hide already-read
  posts**, the threads you opened go too.
- **No added search links** *(Options, on by default)* — Reddit turns some phrases in
  comments and posts into links to a Reddit search for them, links the author never wrote.
  They're plain text here. Switch **Remove Reddit's added search links** off to get them back;
  either way they keep Reddit's `<search-telemetry-tracker>` wrapper, so other add-ons that
  look for it (such as Reddit AI Link Remover) still find them.
- **Saving logged out** — **save** under a post works without an account too: the post is kept
  in this browser until you unsave it (Options' **Export** includes it; "Clear read thread data"
  doesn't touch it). **saved** in the top bar lists them, the latest saved first, without asking
  Reddit anything. A post whose comment count was seen to grow since you last read it says "new
  comments"; **check for new comments** asks Reddit (20 at a time, like the "read" page below),
  and then it says how many ("5 new"). A peek at a post asks for that one too. Filters and "hide
  read posts" don't apply there. Logged in, saving
  is Reddit's own, and **saved** opens your profile's saved tab.
- **Read threads with new comments** — **read**, after a subreddit's sort tabs, lists the
  threads you opened there in the last 7 days that have new comments since, most recently read
  first, each with its "N new"; it checks as you open it. "all subreddits" beside it (`/read/`)
  does the same for every subreddit (nothing is checked by itself while it has recent answers to
  show). "untrack" drops one until you
  open it again. Logged out, a subreddit's read page first looks for its threads in the
  subreddit's own first page (free if you just came from it, else about two requests for 25
  posts), then checks the rest 20 at a time, about one a second ("check 20 more" for the next
  ones; Esc or "stop" ends a batch), stopping early rather than use up Reddit's limit; a box at
  the bottom shows how far it has got. A thread opened with an older version of the add-on
  shows only on the "all subreddits" page (its record doesn't say where it is). Each check is
  one request, at the thread's full address as recorded when you opened it (such an older
  thread takes two the first time it's checked: Reddit redirects its short address, and the
  check then records the full one).
- **User tags & hover cards** — colored labels on users; hover a name or subreddit
  for a quick info card. On a subreddit (or a combined `r/a+b`), hover its name at the
  top to make the sort you're looking at its default ("make **top (past week)** the
  default sort", with undo).
- **Uncluttered pictures and videos** — a picture's download button and a video's
  controls show only while the pointer is over it (or the video has keyboard focus; a tap
  on a touch screen).
- **Videos without H.264** — in a browser that can't play H.264 (Firefox on Linux
  without the system's FFmpeg libraries, Windows "N" editions, some Chromium builds),
  the add-on plays Reddit's videos and GIFs itself, with sound, using FFmpeg compiled to
  WebAssembly.
- **Hover previews** — hover an image post's link to see its picture; in search
  results, hover a result's picture or title to read the post (its text, picture
  and where a link post points) without opening it.
- **Logged in, it's interactive** — vote (arrows show your votes), **save**, **hide**,
  **report**, **reply** / comment with a live markdown preview and a "big editor",
  **edit** and **delete** your own posts and comments, **join / leave** from the
  sidebar, an old-reddit **inbox** (`/message/…`: replies, mentions, messages; mark
  read / unread, reply), your **saved / upvoted / downvoted / hidden** tabs, and
  RES-style vote weight (`[+3]` after users you've voted on). Shortcuts: `a`/`z`
  vote, `r` reply, `s` save, `h` hide.

> Earlier versions were a lighter CSS **skin** of new Reddit (and before that, a
> **redirect** to old.reddit.com). Both were superseded by this full rebuild — see
> the git history / older releases if you want them.

---

## Screenshots

> Rendered from the extension's **own output** (its builders + the bundled
> old-Reddit stylesheet) with **sample data** — not a live-Reddit capture (Reddit
> blocks this build environment). In your browser it looks the same, with your feeds.

**Subreddit listing** — header, sidebar (search + rules), ranked posts, vote
arrows, and per-post `[+]` expandos:

![Old Reddit subreddit listing](screenshots/listing.png)

**Comments** — `[–]` collapse toggles, the *sorted by* menu, an inline
`preview.redd.it` image, and the auto-loading "load more comments":

![Old Reddit comments page](screenshots/comments.png)

**Night mode** (optional dark theme):

![Night mode](screenshots/dark.png)

---

## Install on Firefox

### Option 1 — Firefox Add-ons store (recommended, one click)

**[▶ Install from Firefox Add-ons (addons.mozilla.org)](https://addons.mozilla.org/addon/68acaf9111064d669ba0/)**

1. Open the link above **in Firefox**.
2. Click **Add to Firefox** → **Add**.
3. Open any subreddit — e.g. `https://www.reddit.com/r/pics` — and it renders in the
   classic layout. No Reddit account needed (logging in adds old Reddit's own sidebars and
   rebuilt user/search pages — see [limitations](#experimental-rebuild-mode)).
4. Manage it any time from the toolbar button (quick toggles) or
   `about:addons` → **Classic Layout for Reddit** → **Preferences** (all settings + filters).

It's reviewed and signed by Mozilla, so it installs permanently and auto-updates.

### Option 2 — From the signed `.xpi` (GitHub Releases)

1. Download the latest **`.xpi`** from the
   [**Releases**](https://github.com/mkornreich/old_reddit/releases/latest) page.
2. Install it either way:
   - **Drag** the `.xpi` onto any Firefox window → click **Add**, or
   - `about:addons` → the gear ⚙️ → **Install Add-on From File…** → pick the `.xpi`.

The `.xpi` is signed by Mozilla, so it installs permanently on regular Firefox and
survives restarts.

### Option 3 — Temporary, from source (no signing, great for hacking)

1. Clone this repo.
2. Open **`about:debugging`** → **This Firefox** → **Load Temporary Add-on…**.
3. Select **`manifest.json`** in the repo.
4. It runs until you restart Firefox.

### Option 4 — Build & sign it yourself

Firefox only installs a *permanent* add-on if it's signed by Mozilla. To produce
your own signed `.xpi` with [`web-ext`](https://extensionworkshop.com/documentation/develop/getting-started-with-web-ext/):

```bash
npm install
npm run lint
npm run sign:unlisted   # needs AMO API key + secret; produces a signed .xpi
```

AMO credentials (a JWT **issuer** + **secret**) come from
<https://addons.mozilla.org/developers/addon/api/key/>, passed via the
`WEB_EXT_API_KEY` / `WEB_EXT_API_SECRET` environment variables. Then install the
resulting `.xpi` as in Option 1.

> **Note:** requires Firefox **142+** (set in `manifest.json`).

---

## Install on Microsoft Edge

**[▶ Install from the Microsoft Edge Add-ons store](https://microsoftedge.microsoft.com/addons/detail/classic-layout-for-reddit/jpccopdjifaoidblbnhaeobelcldnoop)**

One-click install, reviewed by Microsoft — it installs permanently and auto-updates, with no Developer mode needed.

1. Open the link above **in Microsoft Edge**.
2. Click **Get** → **Add extension**.
3. Open any subreddit — e.g. `https://www.reddit.com/r/pics` — and it renders in the
   classic layout. No Reddit account needed (logging in adds old Reddit's own sidebars and
   rebuilt user/search pages — see [limitations](#experimental-rebuild-mode)).
4. Manage it any time from the toolbar button (quick toggles) or
   `edge://extensions` → **Details** → **Extension options** (all settings + filters).

> Edge is Chromium-based, so you can alternatively load it **unpacked** for development
> (see the Chrome steps below) — but the store is the easy path.

---

## Install on Chrome, Brave, and Opera

There's no Chrome Web Store listing yet, so install it **unpacked**. All three are
Chromium-based, so the **same folder** loads in every one of them.

1. Get the extension folder, and put it somewhere you'll **keep in place** (Chrome
   remembers the path; if you move or delete the folder, the extension breaks on
   next launch):
   - **Easiest:** download `classic-layout-<version>-chrome.zip` from the
     [latest release](https://github.com/mkornreich/old_reddit/releases/latest) and
     **extract it** (Chrome can't load the `.zip` itself).
   - **From a clone of this repo:** run `node scripts/build-chromium-zip.mjs`. It
     writes the ready-to-load folder `dist/chromium/`. Don't load the repo folder
     itself: its manifest has Firefox-only keys, and `node_modules` contains files
     Chrome refuses to load.
2. Open the extensions page by typing one of these in the address bar (these
   can't be clickable links):
   - Chrome: `chrome://extensions`
   - Brave: `brave://extensions`
   - Opera: `opera://extensions`
3. Turn on **Developer mode** (toggle top-right on Chrome/Brave/Opera; left sidebar on Edge).
4. Click **Load unpacked** and select the **extracted folder** (or `dist/chromium`):
   the folder that directly contains `manifest.json`, not a file and not its parent.
5. Open `https://www.reddit.com/r/pics` — it should be restyled. Pin the toolbar
   button via the puzzle-piece 🧩 icon to toggle the skin, or use **Details →
   Extension options**.

> **Heads-up:** unpacked extensions run in Developer mode. A browser update or
> profile reload can auto-disable a dev-mode extension — just re-enable it at
> `chrome://extensions` if that happens.
>
> **Polished option:** publishing to the Chrome Web Store ($5 one-time developer
> fee) gives one-click installs that survive updates and need no Developer mode.
> Brave and Opera can install from the Chrome Web Store too. (Edge already has its
> own one-click store listing — see above.)

### Publishing to the Chrome Web Store

A ready-to-upload package is checked in at
**[`dist/classic-layout-for-reddit-chrome-<version>.zip`](dist/)** (`manifest.json`
at the zip root, Firefox-only manifest keys stripped). To publish:

1. Register once at the [Chrome Web Store developer dashboard](https://chrome.google.com/webstore/devconsole/)
   (one-time $5 USD fee).
2. **New item** → upload the zip.
3. Fill in the listing: a ≥1280×800 screenshot, a description, and the privacy
   section — declare **no data collected** (the extension only reads Reddit pages
   to restyle them and stores a single on/off flag locally).
4. Submit for review.

To rebuild the zip after changes:

```bash
node scripts/build-chromium-zip.mjs     # -> dist/classic-layout-for-reddit-chrome-<version>.zip + dist/chromium/
```

It packages the same files as the Firefox build but drops the Firefox-only manifest
keys: `background.scripts` (Firefox needs it to run the background script; Edge's
store rejects it in Manifest V3) and `browser_specific_settings`. The **same zip**
uploads to the [Edge Add-ons](https://partner.microsoft.com/dashboard/microsoftedge/)
store.

---

## Experimental: Rebuild mode

Turn on **Rebuild frontend** (toolbar/options toggle) and, on a subreddit /
front-page **listing**, a post's **comments** page, a **user profile**, or a
**search**, the
extension stops *skinning* new Reddit and instead **rebuilds old Reddit's real
frontend**: it fetches the data from Reddit's JSON
API and renders old Reddit's actual `#siteTable` of `.thing.link` items — ranks,
vote arrows, thumbnails, taglines, comment counts, an **expando button** (click to
reveal a post's image/video/gallery/self-text inline), sort tabs, next/prev paging, the
**time filter** (`top`/`controversial`: past hour → all time), and the **subreddit
sidebar** (description + rules, from `/about.json` + `/about/rules.json`) — styled by
old Reddit's genuine archived stylesheet (`vendor/oldreddit.css`, the 2019 desktop
CSS, bundled with its asset URLs rewritten to `redditstatic.com`).

**How the data works:** a content script does a same-origin
`fetch('…/.json', {credentials:'include'})` that rides your logged-in session.
Logged out, Reddit answers every `.json` with a `403` "blocked by network
security" page, so the extension instead reads the same data out of the HTML
Reddit still serves (the listing partials new Reddit pages through, and each
thread page — every post/comment carries its score, author, time, etc. as
attributes) and maps it onto the JSON shape the renderer expects.

**Honest limitations (please read):**

- **Logged out works, with less.** Subreddit listings (every sort and time
  filter, stickies on top), the front page, r/popular, user profiles, and comment threads
  (including "load more comments") all rebuild without an account, and v.redd.it
  videos play inline with sound. The sidebar shows new Reddit's community widgets
  (rules, bookmarks, …) rather than old Reddit's sidebar text. Stickies get their post
  time and author from their own thread page (one small request each, remembered until the
  browser closes, and skipped when Reddit's rate limit is close). User profiles work
  too (overview, submitted and comments, every sort, with karma and cake day in the
  sidebar). A profile Reddit marks mature shows nothing logged out: it says you have to
  log in to confirm your age, as Reddit does, with a link to log in. Search works too
  (every sort and time filter, a subreddit's own search), read from new Reddit's
  search results: they don't say what kind of post each one is, so every title opens
  its thread, there's no `(domain)`, and posts without a picture get no thumbnail;
  Reddit leaves NSFW posts out of logged-out search. Combined `r/a+b` listings work
  too, with infinite scroll, read from the old-reddit page Reddit still serves for
  them (a text post's text, a gallery or a video loads when you open its preview).
  Reddit has started sometimes refusing multi-reddits logged out ("You've been blocked by network
  security", even without the add-on); then Reddit's error page stays, with a band on top
  linking each subreddit. Wiki pages, a profile's private tabs (saved, upvoted…) and custom feeds (`/user/…/m/…`
  multireddits) have no logged-out data source, so those fall back to normal
  Reddit. Adult (NSFW) communities and posts first show
  old reddit's "over 18?" page: one click on **continue**, remembered on that device. Anything that fails **falls back** to letting
  normal Reddit render — it never leaves the page blank.
- **Logged in: voting, saving, hiding, reporting, replying, editing, deleting,
  joining, and the inbox** go through Reddit's classic API the way old reddit's own
  JavaScript did — your session cookie plus the account's modhash from
  `/api/me.json`, same-origin, and only when you click (or press a shortcut). Logged
  out, the buttons stay hidden and the vote arrows point you to the login page.
  Not rebuilt: composing a new message, single message threads, and new modmail.
- **Listings, comments, user profiles, and search.** Post permalinks render old
  Reddit's comments page (nested tree, "sorted by" menu, "load more" via
  morechildren); `/user/{name}` renders the profile (overview/submitted/comments
  tabs + karma sidebar); `/search` renders results with sort/time filters. Every
  page carries the real old-Reddit **header** (username, karma, mail badge, the
  subreddit bar — from `/api/me.json`) and old Reddit's **search box** at the top of
  the sidebar, right where it belongs. A thread also gets old reddit's box beside it
  (the day it was posted, its points and how many votes were up, its `redd.it`
  short link) and its suggested sort marked ("qa (suggested)" on an AMA); a poll
  shows its choices, the votes and when voting closes, with the results once it has
  closed (voting itself is on Reddit). Comments and posts carry old reddit's marks:
  a moderator's green name and [M] (an admin's [A]), "stickied comment", OC, a `*`
  after the time when edited, the cake on a cake day, "score hidden" where the
  subreddit hides new scores, and folded where Reddit folds them. Modtools, wiki,
  and settings still fall through to normal Reddit.
- **Fragile & unsupported.** The cookie `.json` path has no SLA; Reddit could close
  it. Media embeds/galleries, awards, and live updates aren't reproduced. Treat
  this as a proof-of-concept.

With Rebuild off (default), the extension is just the CSS skin described above.

---

## Develop

```bash
npm install
npm start          # web-ext run: live-reloading test profile
npm run lint       # web-ext lint
npm run build      # distributable .zip in web-ext-artifacts/
```

---

## Options

Click the toolbar button (or open the add-on's preferences in `about:addons`):

- **Enable old Reddit** — master on/off.
- **Night mode** — dark theme (off by default).
- **Infinite scroll** — auto-load the next page of posts (on by default).
- **Infinite scroll for comments** — auto-load "load more comments" in a thread (on by default).
- **Filters** *(Options page)* — hide posts by subreddit / user / domain / title keyword.
- **Hide posts you've seen** *(Options page)* — leave out posts seen in a listing on an earlier visit (off by default).
- **Remove Reddit's added search links** *(Options page)* — the links Reddit adds to phrases in comments and posts become plain text (on by default).

Keyboard nav, comment collapse, hover cards, user tags, back-to-top and inline
expandos are always on. All settings live in `storage.local`.

---

## How it works

A single content script ([common.js](common.js) + [rebuild.js](rebuild.js)) runs at
`document_start` on `www.reddit.com` / `sh.reddit.com`:

- **Route** — [common.js](common.js) maps the URL to a listing / comments / user /
  search route (else it leaves new Reddit alone).
- **Fetch** — a same-origin `fetch('{path}/.json', {credentials:'include'})` (and
  `/api/me.json`, `/about.json`, `morechildren`, …) rides your logged-in session;
  actions you take (vote, save, comment, …) POST to Reddit's classic `/api/…` with
  the modhash.
  Logged out, those `403`, so listings, threads and search are parsed from Reddit's own
  server-rendered HTML instead (`/svc/shreddit/…` partials and the thread page).
- **Render** — [rebuild.js](rebuild.js) builds old Reddit's real markup from the JSON
  and swaps out new Reddit's `<body>`, styled by
  [vendor/oldreddit.css](vendor/oldreddit.css) (the archived 2019 stylesheet, asset
  URLs rewritten to `redditstatic.com`).
- **Enhance** — keyboard nav, comment collapse, infinite scroll, night mode, filters,
  user tags, hover cards and inline expandos run on the rebuilt DOM.
- **Fail safe** — a visibility guard + watchdog; a page the extension can't load
  reveals normal Reddit instead of a blank page.

---

## Files

| File | Purpose |
|------|---------|
| `manifest.json` | MV3 manifest (Firefox + Chrome), registers the content scripts |
| `rebuild.js` | Content script: rebuilds old Reddit from the JSON API + all RES-style features |
| `vendor/oldreddit.css` | Old Reddit's real archived 2019 stylesheet (source) |
| `vendor/oldreddit.bundled.css` | The above with asset URLs rewritten — the file injected at runtime |
| `vendor/dash.mediaplayer.min.js` | [dash.js](https://github.com/Dash-Industry-Forum/dash.js) (BSD-3-Clause) — MSE playback for v.redd.it videos with audio |
| `softvideo.mjs` | The add-on's own video player, for a browser that can't play H.264: reads the MP4, decodes it with `vendor/libav`, draws it into the page's `<video>`, plays the sound with Web Audio |
| `softvideo-frame.html` / `softvideo-frame.js` | The same decoder in a hidden page of the add-on's, where the page won't let the add-on's scripts compile WebAssembly (Chromium applies Reddit's Content-Security-Policy to them) |
| `vendor/libav/` | [libav.js](https://github.com/Yahweasel/libav.js) 6.11.9.0.2 (FFmpeg 9.0.2 in WebAssembly, LGPL 2.1+), built with only the MP4 demuxer and the H.264 and AAC decoders — see its README for the config and hashes |
| `scripts/build-libav.sh` | Rebuilds `vendor/libav` from libav.js's source in the `emscripten/emsdk:6.0.5` container |
| `scripts/build-css.mjs` | Rebuilds `oldreddit.bundled.css` from the source |
| `common.js` | Shared prefs + listing-route parser (content scripts + settings UI) |
| `settings.js` | Wires the toggles to storage |
| `popup.html` / `options.html` / `settings.css` | Toolbar popup and options UI |
| `icons/icon.svg` | Source vector icon |
| `icons/icon-{16,32,48,128}.png` | Extension icons (PNG — required by Chrome) |

No build step. The third-party runtime dependencies are
[dash.js](https://github.com/Dash-Industry-Forum/dash.js), vendored at
`vendor/dash.mediaplayer.min.js`, and [libav.js](https://github.com/Yahweasel/libav.js),
built by `scripts/build-libav.sh` into `vendor/libav/`.

---

## License

MIT — see [LICENSE](LICENSE).

This project also bundles [dash.js](https://github.com/Dash-Industry-Forum/dash.js)
(BSD-3-Clause) — see [dash.js's LICENSE](https://github.com/Dash-Industry-Forum/dash.js/blob/master/LICENSE.md) —
and [libav.js](https://github.com/Yahweasel/libav.js) with [FFmpeg](https://ffmpeg.org/)
(LGPL 2.1 or later: the license text is at the top of
`vendor/libav/libav-6.11.9.0.2-h264-aac-play.wasm.mjs`, and the source and build steps are in
[vendor/libav/README.md](vendor/libav/README.md)).
