# Privacy Policy — Old Reddit

_Last updated: 2026-12-29_

**Old Reddit** ("the extension") does **not collect, store, transmit, sell, or
share any personal data.** It has no analytics, no tracking, no accounts, and no
servers operated by the developer.

## What the extension does

The extension runs only on `reddit.com` (and its subdomains such as `www`, `new`,
`sh`, `np`, `amp`). On those pages it re-renders Reddit in the classic "old Reddit"
layout, using data it reads from **Reddit's own website**.

## Data the extension stores

The extension saves a small amount of data **on your device only**, in the
browser's built-in extension storage. This never leaves your device and is never
sent to the developer or any third party.

**Kept until you change or remove it** (`storage.local`, or your browser's own
settings sync for your settings, favorites and filters):

- your settings (enabled/disabled, night mode, infinite scroll, layout, keys);
- your own **filter lists** (subreddits / users / domains / keywords you choose to hide),
  **favorite subreddits**, **per-subreddit preferences** and **user tags** (labels you
  attach to Reddit usernames);
- a tally of **your own votes per Reddit user** (e.g. "+3"), shown next to their
  name — counted from votes you cast through the extension (logged in only);
- the **posts you save while logged out** (their title, address, subreddit, author and
  flair, when you saved them, and their comment counts as last read and last seen, for
  "new comments"), until you unsave them. Saves you make while logged in are Reddit's.

**Records of what you read**, used only to show them back to you on Reddit's pages:
which comment threads and posts you've opened (with timestamps and comment counts, to
highlight comments that are new since your last visit), when you last visited each
subreddit (for "since last visit" on top/controversial), which posts you've seen in
listings and when (only while **Hide posts you've seen** is on, to hide them later), comments you collapsed,
recently visited subreddits (if that option is on), the comment sort you chose per
subreddit, copies of subreddits' own styles (so they show at once), and your answer to
the "over 18?" question.

- **While you're logged in to Reddit**, these are kept in `storage.local`, like your
  settings.
- **While you're logged out**, they're kept only in the browser session's memory
  (`storage.session`) and are **gone when you close the browser**. Nothing about your
  logged-out browsing is written to disk, except the posts you choose to save (above). (Records an earlier version saved while you
  were logged out are moved there the first time the extension sees you logged out,
  so they're gone at the end of that session.)
- **Exception, only if you opt in:** with **Keep read threads and subreddit visits while
  logged out** on (Options → Read threads and subreddit visits), the threads and posts
  you open while logged out (with their comment counts), the posts you've seen and your
  subreddit visits are kept in `storage.local` too, so "N new", read marks, "since last
  visit" and hidden seen posts survive closing the browser. They're kept apart from the ones saved while logged in:
  turning the option off moves just them back into the session's memory, so they're
  gone when the browser closes. This option applies to the device you set it on; it
  isn't synced.

**Clear read threads and subreddit visits** (Options → Read threads and subreddit
visits) deletes the record of the threads
and posts you've read, with their comment counts, of the posts you've seen, and of your
subreddit visits, from all places at once, whether they were saved while logged in or out.

Your browser's "clear history / data on exit" setting doesn't touch extension
storage. You can clear all of it at any time by removing the extension.

## Network requests

To display Reddit in the old layout, the extension makes requests **only to Reddit
itself** (`reddit.com`), on your behalf, using your existing Reddit session (logged
in or not) — the same requests your browser already makes when you use Reddit.
Examples: subreddit and comment listings (`…/.json`, or — when logged out — the
same pages' HTML that Reddit's own site loads), your identity for the header
(`/api/me.json`), and subreddit info (`…/about.json`).

When you're logged in and **you** act — vote, save or unsave, hide, report, post a
comment or reply, edit or delete your own post or comment, join or leave a
subreddit, or open / mark messages in your inbox — the extension sends that action
to Reddit's own API (`reddit.com/api/…`) with your session, exactly as old Reddit's
website did. Nothing is sent unless you take the action (opening your inbox marks
the messages it shows as read, as on old Reddit).

These requests go **to Reddit, and only to Reddit.** The extension sends **no data
to the developer or to any other party**, and contacts no other servers, with one
exception you have to turn on yourself:

**Bluesky, Twitter/X and Giphy previews (off until you enable them).** Reddit's
page blocks these sites' own embeds, so a post linking to one shows an "Enable …
previews" button. Only if you click it, and grant the permission your browser then
asks for, does the extension fetch the linked post from that site to show it
inline: Bluesky from `public.api.bsky.app`, Twitter/X from
`cdn.syndication.twimg.com` (or `publish.twitter.com`), Giphy from `giphy.com`.
The request names only the post being previewed, and carries no cookies. The
post's pictures and video then load from the site's own media servers
(`cdn.bsky.app`, `video.bsky.app`, `pbs.twimg.com`, `video.twimg.com`), like any
picture on a web page. That site can see your IP address and which post you
previewed, as with any embed. Previews of posts you don't open aren't fetched.

## Permissions

- **`storage`** — to save your settings locally (see above).
- **Host access to `reddit.com`** — to run on Reddit pages and read Reddit's own
  data to render the old layout.
- **Optional, only if you enable previews:** access to `public.api.bsky.app`
  (Bluesky), `cdn.syndication.twimg.com` and `publish.twitter.com` (Twitter/X), and
  `giphy.com` (Giphy), each asked for separately. You can withdraw it in your
  browser's add-on settings.

## Third parties

No third-party services, SDKs, analytics, or advertising are used. The only other
sites the extension contacts are the ones whose previews you enable (see above).

## Changes

If this policy changes, the updated version will be published in this repository.

## Contact

Questions or concerns:
[open an issue](https://github.com/mkornreich/old_reddit/issues) on the project's
GitHub repository.
