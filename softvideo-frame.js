// The add-on's own video decoder (libav.js) in a hidden page of the add-on, for softvideo.mjs
// where the page won't let the add-on's scripts compile WebAssembly: Chromium applies the
// page's Content-Security-Policy to them, and Reddit's has no 'wasm-unsafe-eval'. This page
// has the add-on's own policy (manifest.json: content_security_policy).
//
// softvideo.mjs sends one MessagePort when the page has loaded; over it come
//   { id, op: "new" }                     → a new libav instance, answered with its number
//   { id, op: "call", inst, fn, args }    → libav[fn](...args) on that instance, answered with its result
//   { id, op: "free", inst }              → the instance is dropped (its memory with it)
// and back go { id, result } or { id, error }, and { op: "read", inst, name, pos, len } when
// libav needs more of a file (softvideo.mjs answers with ff_block_reader_dev_send).
import LibAV from "./vendor/libav/libav-6.11.9.0.2-h264-aac-play.mjs";

const insts = new Map();
let next = 1;
let port = null;

addEventListener("message", (e) => {
  // (the first port only: the page's own scripts can see this frame too)
  if (port || !e.ports || !e.ports[0] || e.data !== "orr-softvideo") return;
  port = e.ports[0];
  port.onmessage = (m) => handle(m.data || {});
});

async function handle({ id, op, inst, fn, args }) {
  try {
    let result;
    if (op === "new") {
      const lib = await LibAV.LibAV({ noworker: true, nothreads: true });
      const k = next++;
      insts.set(k, lib);
      lib.onblockread = (name, pos, len) => port.postMessage({ op: "read", inst: k, name, pos, len });
      result = k;
    } else if (op === "free") {
      insts.delete(inst);
    } else if (op === "call") {
      const lib = insts.get(inst);
      if (!lib) throw new Error("no such decoder");
      if (typeof lib[fn] !== "function") throw new Error("no such call: " + fn);
      result = await lib[fn](...(args || []));
    }
    port.postMessage({ id, result });
  } catch (err) {
    port.postMessage({ id, error: String((err && err.message) || err) });
  }
}
