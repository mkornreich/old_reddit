// Turns a staged copy of the add-on (stage-ext.mjs) into a test build that reads every post's video
// as if Reddit had sent it the way it sometimes does (2026-12-15, r/mexico), so the fallbacks can be
// tested whenever needed, not just when Reddit happens to send that page:
//   no-mp4     the player without its MP4 list (packaged-media-json): the video plays from v.redd.it's
//              manifest (dash.js, or the add-on's own player);
//   no-player  no player at all, just its poster picture: the same, found from the post's v.redd.it link.
//   node variant-build.mjs <staged-dir> no-mp4|no-player
// Then run soft-video-check.mjs / video-bar-check.mjs on <staged-dir>. Never ship the result.
import fs from "node:fs";
import path from "node:path";

const [dir, variant] = process.argv.slice(2);
const file = path.join(dir || "", "rebuild.js");
if (!dir || !fs.existsSync(file) || !["no-mp4", "no-player"].includes(variant)) {
  console.error("usage: node variant-build.mjs <staged-dir> no-mp4|no-player");
  process.exit(2);
}
let s = fs.readFileSync(file, "utf8");
const patch = (anchor, add) => {
  if (s.split(anchor).length !== 2) { console.error("variant-build: rebuild.js changed, can't find: " + anchor.trim()); process.exit(1); }
  s = s.replace(anchor, add(anchor));
};
if (variant === "no-mp4") {
  patch("      const mp4 = packagedMp4(player);\n", () => "      const mp4 = null; // (test build: no MP4 list)\n");
} else {
  patch("    media.querySelectorAll(\"shreddit-blurred-container > [slot='blurred']\").forEach((n) => n.remove());\n", (a) => a +
    "    media.querySelectorAll(\"shreddit-player, shreddit-player-2\").forEach((p) => { const im = document.createElement(\"img\"); " +
    "im.setAttribute(\"data-post-media-primary\", \"\"); im.setAttribute(\"src\", p.getAttribute(\"poster\") || \"\"); p.replaceWith(im); }); // (test build: no player)\n");
}
fs.writeFileSync(file, s);
console.log(`${file}: ${variant}`);
