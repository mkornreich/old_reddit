// The add-on's own video player, for a browser that can't play H.264 (2026-12-15).
//
// Every video Reddit serves (v.redd.it, packaged-media.redd.it, a GIF's MP4 rendition) and
// most others it links to (Imgur, Giphy, Twitter) are H.264 + AAC in MP4. Some browsers can't
// decode those: Firefox on Linux without the system's FFmpeg libraries, Windows "N" editions
// without the Media Feature Pack, Opera on Linux, some Chromium builds. There every video
// stayed a black box. Here the MP4 is read over range requests, demuxed and decoded by
// FFmpeg compiled to WebAssembly (libav.js, vendor/libav: the MP4 demuxer and the H.264 and
// AAC decoders, nothing else), the pictures drawn on a canvas that feeds the page's own
// <video> element (canvas.captureStream → srcObject), and the sound played with Web Audio.
//
// The <video> keeps its place, size, poster and everything the add-on hangs on it (the
// control bar, autoplay, mute-all, fullscreen): its play(), pause(), paused, currentTime,
// duration and friends answer for this player instead (attach), and it fires the usual
// events. Its own volume, muted, playbackRate and loop are read as they are.
//
// Decoding runs on the page's thread (an add-on's worker can't be started from a content
// script) — or, where the page won't let the add-on's scripts compile WebAssembly (Chromium
// applies Reddit's Content-Security-Policy to them), in a hidden page of the add-on's
// (softvideo-frame.html), called through a MessageChannel: about 6 ms a 720p frame on a laptop, and a Reddit video is read at 480 lines at
// most. A silent video (a GIF) plays only while it's on screen, and only MAX_LOADED players
// keep a decoder loaded at once.
import LibAV from "./vendor/libav/libav-6.11.9.0.2-h264-aac-play.mjs";

const CHUNK = 512 * 1024; // bytes per range request
const CHUNKS_KEPT = 12;
const VQ_LOW = 10, VQ_MAX = 30; // decoded pictures kept ahead
const MAX_LOADED = 4; // decoders kept (each is 24 MB and more): a paused player's goes first
const players = new Set();

const yieldToPage = () => new Promise((r) => setTimeout(r, 0));

// ---- the bytes ----
// An MP4 read in chunks over range requests. (Cross-origin, a response's Content-Range
// can't be read, but a plain GET's Content-Length can: the size comes from one that's
// stopped as soon as its headers are in.)
class RangeFile {
  constructor(url) {
    this.url = url;
    this.size = 0;
    this.chunks = new Map(); // index → Promise<Uint8Array> (most recently used last)
    this.error = null; // the last request's failure (libav only says it couldn't read)
  }
  async open() {
    const res = await fetch(this.url);
    if (!res.ok) throw new Error("HTTP " + res.status);
    this.size = parseInt(res.headers.get("content-length") || "", 10);
    try { res.body.cancel().catch(() => {}); } catch (e) { /* no body */ }
    if (!(this.size > 0)) throw new Error("the video's size is unknown");
  }
  chunk(i) {
    let p = this.chunks.get(i);
    if (p) {
      this.chunks.delete(i);
      this.chunks.set(i, p);
      return p;
    }
    const from = i * CHUNK, to = Math.min(this.size, from + CHUNK) - 1;
    p = fetch(this.url, { headers: { Range: `bytes=${from}-${to}` } }).then(async (res) => {
      if (res.status !== 206 && res.status !== 200) throw new Error("HTTP " + res.status);
      const got = new Uint8Array(await res.arrayBuffer());
      // (copied into an array of the add-on's own: in Firefox a content script's fetch hands back
      // the page's ArrayBuffer, and libav, working on one of the page's arrays, is refused
      // access to its constructor)
      const b = new Uint8Array(got.length);
      b.set(got);
      return res.status === 200 ? b.subarray(from, to + 1) : b; // (a server that ignored the range)
    });
    p.catch((e) => { this.chunks.delete(i); this.error = e; });
    this.chunks.set(i, p);
    while (this.chunks.size > CHUNKS_KEPT) this.chunks.delete(this.chunks.keys().next().value);
    return p;
  }
  // [start, bytes]: the chunk holding pos (and the next one on its way)
  async read(pos) {
    const i = Math.floor(pos / CHUNK);
    const data = await this.chunk(i);
    if ((i + 1) * CHUNK < this.size) this.chunk(i + 1).catch(() => {});
    return [i * CHUNK, data];
  }
}

// A Reddit video's DASH manifest → its picture file (at most 480 lines: it's decoded in
// software) and its sound file.
async function filesFromManifest(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error("HTTP " + res.status);
  const doc = new DOMParser().parseFromString(await res.text(), "application/xml");
  const base = url.replace(/\/[^/]*$/, "/");
  const reps = Array.from(doc.getElementsByTagName("Representation")).map((r) => {
    const set = r.parentElement;
    const kind = (r.getAttribute("mimeType") || (set && (set.getAttribute("mimeType") || set.getAttribute("contentType"))) || "") + " " + (r.getAttribute("codecs") || "");
    const b = r.getElementsByTagName("BaseURL")[0];
    const file = b && b.textContent.trim();
    return file ? { audio: /audio|mp4a/i.test(kind), height: parseInt(r.getAttribute("height"), 10) || 0, bandwidth: parseInt(r.getAttribute("bandwidth"), 10) || 0, url: new URL(file, base).href } : null;
  }).filter(Boolean);
  const vids = reps.filter((r) => !r.audio).sort((a, b) => a.height - b.height || a.bandwidth - b.bandwidth);
  const fit = vids.filter((r) => r.height && r.height <= 480);
  const video = fit.length ? fit[fit.length - 1] : vids[0];
  const audio = reps.filter((r) => r.audio).sort((a, b) => b.bandwidth - a.bandwidth)[0];
  if (!video) throw new Error("no picture in the manifest");
  return { video: video.url, audio: audio ? audio.url : null };
}

// ---- the decoder: libav here, or in the add-on's hidden page ----
let wasmOk = null;
function wasmHere() {
  if (wasmOk === null) {
    try { wasmOk = new WebAssembly.Instance(new WebAssembly.Module(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0))) instanceof WebAssembly.Instance; } catch (e) { wasmOk = false; }
  }
  return wasmOk;
}
let hostP = null;
// the hidden page, loaded once (again if the page took it out)
function frameHost() {
  if (hostP) return hostP.then((h) => (h.frame.isConnected ? h : ((hostP = null), frameHost())));
  hostP = new Promise((resolve, reject) => {
    const frame = document.createElement("iframe");
    const url = new URL("softvideo-frame.html", import.meta.url).href;
    frame.src = url;
    frame.setAttribute("aria-hidden", "true");
    frame.tabIndex = -1;
    frame.style.setProperty("display", "none", "important");
    const pending = new Map(), byInst = new Map();
    let id = 0;
    const timer = setTimeout(() => reject(new Error("the add-on's decoder page didn't load")), 15000);
    frame.addEventListener("load", () => {
      clearTimeout(timer);
      const ch = new MessageChannel();
      ch.port1.onmessage = (e) => {
        const d = e.data || {};
        if (d.op === "read") { const lib = byInst.get(d.inst); if (lib && lib.onblockread) Promise.resolve(lib.onblockread(d.name, d.pos, d.len)).catch(() => {}); return; }
        const p = pending.get(d.id);
        if (!p) return;
        pending.delete(d.id);
        if ("error" in d) p.reject(new Error(d.error)); else p.resolve(d.result);
      };
      frame.contentWindow.postMessage("orr-softvideo", new URL(url).origin, [ch.port2]);
      const send = (msg) => new Promise((res, rej) => { const k = ++id; pending.set(k, { resolve: res, reject: rej }); ch.port1.postMessage(Object.assign({ id: k }, msg)); });
      resolve({ frame, send, byInst });
    }, { once: true });
    document.documentElement.appendChild(frame);
  });
  hostP.catch(() => { hostP = null; });
  return hostP;
}
// a libav instance in the hidden page, with the same (asynchronous) calls as one here; its
// constants and i64tof64 are libav's own, from the module
async function remoteLibav() {
  const host = await frameHost();
  const inst = await host.send({ op: "new" });
  const local = { onblockread: null, remote: true, terminate: () => { host.byInst.delete(inst); host.send({ op: "free", inst }).catch(() => {}); } };
  const lib = new Proxy(local, {
    get(t, k) {
      if (k in t) return t[k];
      if (typeof k !== "string" || k === "then") return undefined; // (not a promise)
      if (k in LibAV) return LibAV[k];
      return (...args) => host.send({ op: "call", inst, fn: k, args });
    },
    set(t, k, v) { t[k] = v; return true; },
  });
  host.byInst.set(inst, lib);
  return lib;
}
function newLibav() {
  return wasmHere() ? LibAV.LibAV({ noworker: true, nothreads: true }) : remoteLibav();
}

// libav pixel formats → WebCodecs ones
const PIX = { 0: "I420", 12: "I420", 4: "I422", 13: "I422", 5: "I444", 14: "I444" }; // yuv420p, yuvj420p, yuv422p, yuvj422p, yuv444p, yuvj444p

class SoftPlayer {
  // src: { url } (an MP4 with its sound, or none) or { manifest } (a Reddit DASH manifest)
  constructor(video, src, hooks) {
    this.video = video;
    this.src = src;
    this.hooks = hooks || {};
    this.paused = true;
    this.ended = false;
    this.seeking = false;
    this.readyState = 0;
    this.duration = NaN;
    this.pausedAt = 0; // media time while paused
    this.anchorMedia = 0; this.anchorWall = 0; this.anchorAudio = 0; this.audioClock = false;
    this.vq = []; // decoded pictures: { t, frame }
    this.audioKept = []; // { t, dur, buffer }: sound decoded and not yet played (re-scheduled after a pause)
    this.sources = new Set(); // scheduled AudioBufferSourceNodes
    this.audioEnd = 0; // media time the decoded sound reaches
    this.lastDrawnT = -1;
    this.dropBefore = -Infinity; // (pictures before a time sought aren't shown)
    this.gen = 0;
    this.chain = Promise.resolve();
    this.eof = false;
    this.raf = 0;
    this.lastTimeupdate = 0;
    this.loading = null;
    this.destroyed = false;
    players.add(this);
  }

  // ---- loading ----
  load() {
    if (!this.loading) { this.state("loading"); this.loading = this._load(); }
    return this.loading;
  }
  async _load() {
    let vurl, aurl = null;
    if (this.src.manifest) ({ video: vurl, audio: aurl } = await filesFromManifest(this.src.manifest));
    else vurl = this.src.url;
    const files = this.files = { v: new RangeFile(vurl) };
    if (aurl) files.a = new RangeFile(aurl);
    await Promise.all(Object.values(files).map((f) => f.open()));
    makeRoom(this);
    const libav = this.libav = await newLibav();
    libav.onblockread = (name, pos) => {
      const f = files[name];
      return f.read(pos).then(([at, data]) => libav.ff_block_reader_dev_send(name, at, data.slice()), (e) => {
        // (libav here hears of a failed read from the promise; in the hidden page, it's told)
        if (libav.remote) libav.ff_block_reader_dev_send(name, pos, null, { error: String((e && e.message) || e) }).catch(() => {});
        throw e;
      });
    };
    for (const k of Object.keys(files)) await libav.mkblockreaderdev(k, files[k].size);
    const [fmt, streams] = await libav.ff_init_demuxer_file("v");
    const vs = streams.find((s) => s.codec_type === libav.AVMEDIA_TYPE_VIDEO);
    if (!vs) throw new Error("no picture in the file");
    this.v = { fmt, stream: vs, tb: vs.time_base_num / vs.time_base_den };
    [, this.v.c, this.v.pkt, this.v.frame] = await libav.ff_init_decoder(vs.codec_id, { codecpar: vs.codecpar });
    this.v.read = await libav.av_packet_alloc();
    let as = streams.find((s) => s.codec_type === libav.AVMEDIA_TYPE_AUDIO), afmt = fmt;
    if (files.a) {
      const [f2, s2] = await libav.ff_init_demuxer_file("a");
      afmt = f2;
      as = s2.find((s) => s.codec_type === libav.AVMEDIA_TYPE_AUDIO);
    }
    if (as) {
      this.a = { fmt: afmt, stream: as, tb: as.time_base_num / as.time_base_den, own: afmt !== fmt };
      [, this.a.c, this.a.pkt, this.a.frame] = await libav.ff_init_decoder(as.codec_id, { codecpar: as.codecpar });
      this.a.read = this.a.own ? await libav.av_packet_alloc() : this.v.read;
    }
    const dur = vs.duration > 0 ? vs.duration : (await libav.AVFormatContext_duration(fmt)) / 1e6;
    this.duration = dur > 0 ? dur : NaN;
    this.readyState = 1;
    this.fire("durationchange");
    this.fire("loadedmetadata");
  }

  // ---- reading and decoding (one step at a time, in order: see run) ----
  run(fn) {
    const p = this.chain.then(fn);
    this.chain = p.catch(() => {});
    return p;
  }
  frameTime(f, tb) {
    let t = this.libav.i64tof64(f.pts, f.ptshi);
    if (!(t > -1e15)) t = this.libav.i64tof64(f.best_effort_timestamp, f.best_effort_timestamphi);
    return t > -1e15 ? t * tb : NaN;
  }
  // read one batch of packets from the picture file (or the sound file, when that's behind)
  async step(gen) {
    const libav = this.libav;
    const fromAudio = this.a && this.a.own && !this.a.eof && (this.v.eof || this.audioEnd < this.lastQueuedT());
    const src = fromAudio ? this.a : this.v;
    const [res, pk] = await libav.ff_read_frame_multi(src.fmt, src.read, { limit: 64 * 1024 });
    if (gen !== this.gen) return;
    const fin = res === libav.AVERROR_EOF;
    if (res < 0 && !fin && res !== -libav.EAGAIN) throw new Error("couldn't read the video (" + res + ")");
    if (!fromAudio) {
      const vp = pk[this.v.stream.index] || [];
      if (vp.length || fin) {
        const frames = await libav.ff_decode_multi(this.v.c, this.v.pkt, this.v.frame, vp, { fin, ignoreErrors: true, copyoutFrame: "video_packed" });
        if (gen !== this.gen) return;
        for (const f of frames) {
          const t = this.frameTime(f, this.v.tb);
          if (!(t >= this.dropBefore - 0.001)) continue; // (decoding up to a point sought)
          this.vq.push({ t, f });
        }
      }
      if (fin) this.v.eof = true;
    }
    if (this.a && (fromAudio || !this.a.own)) {
      const ap = pk[this.a.stream.index] || [];
      if (ap.length || (fin && fromAudio === !!this.a.own)) {
        const frames = await libav.ff_decode_multi(this.a.c, this.a.pkt, this.a.frame, ap, { fin, ignoreErrors: true });
        if (gen !== this.gen) return;
        frames.forEach((f) => this.takeAudio(f));
      }
      if (fin) this.a.eof = true;
    }
    this.eof = this.v.eof && (!this.a || !this.a.own || this.a.eof);
  }
  lastQueuedT() { return this.vq.length ? this.vq[this.vq.length - 1].t : this.lastDrawnT; }
  needMore() {
    if (this.eof || this.destroyed) return false;
    if (this.vq.length >= VQ_MAX) return false;
    const ahead = document.hidden ? 3 : 1;
    return this.vq.length < VQ_LOW || (this.a && !this.a.eof && this.audioEnd < this.time() + ahead);
  }
  pump() {
    if (this.pumping || !this.libav || this.destroyed) return;
    this.pumping = true;
    const gen = this.gen;
    (async () => {
      try {
        while (gen === this.gen && this.needMore()) {
          await this.run(() => (gen === this.gen ? this.step(gen) : null));
          await yieldToPage();
        }
      } catch (e) {
        this.fail(e);
      } finally {
        this.pumping = false;
      }
      if (gen !== this.gen && !this.destroyed) this.pump();
    })();
  }

  // ---- sound ----
  // (made on play, while the click that asked for it still counts: a browser lets sound start
  // then; before the file's read it's not yet known whether it has sound)
  ensureAudio() {
    if (this.actx || (this.v && !this.a)) return;
    try {
      this.actx = new AudioContext({ latencyHint: "playback" });
      this.gain = this.actx.createGain();
      this.gain.connect(this.actx.destination);
      this.applyVolume();
    } catch (e) { this.actx = null; }
  }
  applyVolume() {
    if (this.gain) this.gain.gain.value = this.video.muted ? 0 : this.video.volume;
  }
  takeAudio(f) {
    const t = this.frameTime(f, this.a.tb);
    const n = f.nb_samples, sr = f.sample_rate, ch = f.channels || (Array.isArray(f.data) ? f.data.length : 2);
    if (!(t >= 0) || !n || !sr) return;
    this.audioEnd = Math.max(this.audioEnd, t + n / sr);
    let planes;
    const F = this.libav;
    if (f.format === F.AV_SAMPLE_FMT_FLTP) planes = f.data;
    else if (f.format === F.AV_SAMPLE_FMT_FLT) planes = Array.from({ length: ch }, (_, c) => Float32Array.from({ length: n }, (_, i) => f.data[i * ch + c]));
    else if (f.format === F.AV_SAMPLE_FMT_S16P) planes = f.data.map((p) => Float32Array.from(p, (x) => x / 32768));
    else if (f.format === F.AV_SAMPLE_FMT_S16) planes = Array.from({ length: ch }, (_, c) => Float32Array.from({ length: n }, (_, i) => f.data[i * ch + c] / 32768));
    else return;
    const buffer = new AudioBuffer({ numberOfChannels: planes.length, length: n, sampleRate: sr });
    planes.forEach((p, c) => buffer.copyToChannel(p, c));
    const a = { t, dur: n / sr, buffer };
    this.audioKept.push(a);
    if (!this.paused && this.audioClock) this.schedule(a);
  }
  schedule(a) {
    const rate = this.rate();
    const when = this.anchorAudio + (a.t - this.anchorMedia) / rate;
    const now = this.actx.currentTime;
    if (when + a.dur / rate <= now) return;
    const src = this.actx.createBufferSource();
    src.buffer = a.buffer;
    src.playbackRate.value = rate;
    src.connect(this.gain);
    if (when >= now) src.start(when);
    else src.start(now, (now - when) * rate);
    this.sources.add(src);
    src.onended = () => this.sources.delete(src);
  }
  stopAudio() {
    this.sources.forEach((s) => { try { s.stop(); } catch (e) { /* not started */ } });
    this.sources.clear();
  }
  dropPlayedAudio(t) {
    this.audioKept = this.audioKept.filter((a) => a.t + a.dur > t);
  }

  // ---- the clock: the sound's when it plays, else the wall's ----
  rate() {
    const r = this.video.playbackRate;
    return r > 0 && r <= 16 ? r : 1;
  }
  time() {
    if (this.paused || this.stalled || this.seeking) return this.pausedAt;
    const t = this.audioClock
      ? this.anchorMedia + Math.max(0, this.actx.currentTime - this.anchorAudio) * this.rate()
      : this.anchorMedia + Math.max(0, performance.now() - this.anchorWall) / 1000 * this.rate();
    return Number.isFinite(this.duration) ? Math.min(t, this.duration) : t;
  }
  // start the clock at pausedAt (and the sound with it, when it can play)
  startClock() {
    this.stopAudio();
    this.anchorMedia = this.pausedAt;
    this.anchorWall = performance.now();
    this.audioClock = !!(this.actx && this.actx.state === "running");
    if (this.audioClock) {
      this.anchorAudio = this.actx.currentTime + 0.05;
      this.dropPlayedAudio(this.pausedAt);
      this.audioKept.forEach((a) => this.schedule(a));
    }
  }

  // ---- pictures ----
  draw(item) {
    const f = item.f;
    const format = PIX[f.format];
    if (!format) throw new Error("unsupported picture format " + f.format);
    if (!this.canvas) {
      this.canvas = document.createElement("canvas");
      this.ctx2d = this.canvas.getContext("2d", { alpha: false });
    }
    const crop = f.crop || {};
    const w = f.width - (crop.left || 0) - (crop.right || 0), h = f.height - (crop.top || 0) - (crop.bottom || 0);
    if (this.canvas.width !== w || this.canvas.height !== h) { this.canvas.width = w; this.canvas.height = h; }
    const vf = new VideoFrame(f.data, {
      // (its planes packed, with no gaps between the lines: Firefox draws a frame whose lines are
      // padded, as libav lays them out, as diagonal streaks)
      format, codedWidth: f.width, codedHeight: f.height, timestamp: Math.round(item.t * 1e6),
      visibleRect: { x: crop.left || 0, y: crop.top || 0, width: w, height: h },
    });
    try { this.ctx2d.drawImage(vf, 0, 0); } finally { vf.close(); }
    this.lastDrawnT = item.t;
    if (!this.shown) this.show();
    if (this.readyState < 4) { this.readyState = 4; this.fire("loadeddata"); this.fire("canplay"); }
  }
  // the canvas into the page's <video>
  show() {
    this.shown = true;
    const stream = this.canvas.captureStream();
    this.video.srcObject = stream;
    if (!this.paused) this.nativePlay();
  }
  nativePlay() {
    try { const p = HTMLMediaElement.prototype.play.call(this.video); if (p && p.catch) p.catch(() => {}); } catch (e) { /* ignore */ }
  }
  nativePause() {
    try { HTMLMediaElement.prototype.pause.call(this.video); } catch (e) { /* ignore */ }
  }

  // ---- playing ----
  tick() {
    this.raf = 0;
    if (this.paused || this.destroyed) return;
    if (!this.video.isConnected) { this.pause(); return; }
    if (this.seeking) { this.loop(); return; }
    try {
      const t = this.time();
      this.dropPlayedAudio(t - 0.5);
      let item = null;
      while (this.vq.length && this.vq[0].t <= t + 0.008) item = this.vq.shift();
      if (item) this.draw(item);
      if (!this.vq.length && !this.eof && !this.stalled && t - this.lastDrawnT > 0.3) {
        // the pictures fell behind (the network, or a slow computer): wait for them
        this.pausedAt = Math.max(this.lastDrawnT, 0);
        this.stalled = true;
        this.stopAudio();
        this.fire("waiting");
      } else if (this.stalled && (this.vq.length >= VQ_LOW || this.eof)) {
        this.stalled = false;
        this.startClock();
        this.fire("playing");
      }
      const soundEnd = Math.min(this.audioEnd, Number.isFinite(this.duration) ? this.duration : Infinity);
      if (this.eof && !this.vq.length && !this.stalled && (!this.a || !this.audioClock || t >= soundEnd - 0.05)) { this.finish(); return; }
      if (this.needMore()) this.pump();
      const now = performance.now();
      if (now - this.lastTimeupdate > 250) { this.lastTimeupdate = now; this.fire("timeupdate"); }
    } catch (e) {
      this.fail(e);
      return;
    }
    this.loop();
  }
  loop() {
    if (this.raf || this.paused) return;
    // (a hidden tab gets no animation frames: a timer keeps the sound going)
    this.raf = document.hidden ? setTimeout(() => this.tick(), 200) : requestAnimationFrame(() => this.tick());
  }
  finish() {
    if (this.video.loop) {
      this.seek(0);
      return;
    }
    this.pausedAt = Number.isFinite(this.duration) ? this.duration : this.lastDrawnT;
    this.paused = true;
    this.ended = true;
    this.stopAudio();
    this.nativePause();
    this.fire("timeupdate");
    this.fire("ended");
  }
  play() {
    if (this.destroyed) return Promise.reject(new DOMException("gone", "AbortError"));
    if (!this.paused) return Promise.resolve();
    if (this.silent() && (!this.onScreen() || document.hidden)) { this.autoPaused = true; return Promise.resolve(); } // (see seen)
    this.autoPaused = false;
    this.lastPlayed = performance.now();
    this.paused = false;
    if (this.ended) { this.ended = false; this.pausedAt = 0; this.seek(0); }
    this.ensureAudio();
    const resumed = this.actx && this.actx.state !== "running" ? this.actx.resume().catch(() => {}) : null;
    if (this.shown) this.nativePlay();
    else this.fire("play");
    return this.load().then(async () => {
      if (this.actx && !this.a) { this.actx.close().catch(() => {}); this.actx = this.gain = null; } // (no sound in it)
      if (this.reload) { this.reload = false; if (this.pausedAt > 0) this.seek(this.pausedAt); } // (its decoder was let go: see unload)
      if (resumed) await Promise.race([resumed, new Promise((r) => setTimeout(r, 300))]);
      if (this.paused) return;
      this.startClock();
      this.pump();
      this.loop();
      this.fire("playing");
    }, (e) => { this.fail(e); throw e; });
  }
  pause() {
    if (this.paused) return;
    this.pausedAt = this.time();
    this.paused = true;
    this.stalled = false;
    this.stopAudio();
    if (this.raf) { cancelAnimationFrame(this.raf); clearTimeout(this.raf); this.raf = 0; }
    if (this.shown) this.nativePause();
    this.fire("pause");
  }
  seek(t) {
    t = Math.max(0, Number(t) || 0);
    if (Number.isFinite(this.duration)) t = Math.min(t, this.duration);
    this.pausedAt = t;
    this.ended = false;
    if (!this.libav) { // (before it's loaded: start there)
      this.dropBefore = t;
      if (this.loading) this.loading.then(() => this.seek(this.pausedAt), () => {});
      return;
    }
    const gen = ++this.gen;
    this.seeking = true;
    this.stopAudio();
    this.vq = [];
    this.audioKept = [];
    this.audioEnd = t;
    this.dropBefore = t;
    this.fire("seeking");
    this.run(async () => {
      if (gen !== this.gen) return;
      const L = this.libav;
      const seekIn = (s) => L.avformat_seek_file_max(s.fmt, s.stream.index, Math.floor(t / s.tb), 0, 0);
      await seekIn(this.v);
      await L.avcodec_flush_buffers(this.v.c);
      this.v.eof = false;
      if (this.a) {
        if (this.a.own) { await seekIn(this.a); this.a.eof = false; }
        await L.avcodec_flush_buffers(this.a.c);
      }
      this.eof = false;
    }).then(async () => {
      // the picture at that time, at once (even paused)
      while (gen === this.gen && !this.vq.length && !this.eof) {
        await this.run(() => (gen === this.gen ? this.step(gen) : null));
        await yieldToPage();
      }
      if (gen !== this.gen) return;
      this.seeking = false;
      if (this.vq.length) this.draw(this.vq.shift());
      if (!this.paused) this.startClock();
      this.fire("seeked");
      this.fire("timeupdate");
      this.pump();
      this.loop();
    }).catch((e) => this.fail(e));
  }
  bufferedRanges() {
    const end = Math.max(this.lastQueuedT(), this.pausedAt);
    const has = this.libav && end > 0;
    return { length: has ? 1 : 0, start: () => 0, end: () => end };
  }
  fire(type) {
    const st = { loadedmetadata: "ready", playing: "playing", pause: "paused", waiting: "waiting", ended: "ended" }[type];
    if (st) this.state(st);
    try { this.video.dispatchEvent(new Event(type)); } catch (e) { /* ignore */ }
  }
  // (on the element, for tests and debugging: data-orr-soft, and data-orr-soft-audio while the sound plays)
  state(st) {
    try {
      this.video.dataset.orrSoft = st;
      if (this.audioClock && !this.paused) this.video.dataset.orrSoftAudio = "1"; else delete this.video.dataset.orrSoftAudio;
    } catch (e) { /* ignore */ }
  }
  fail(e) {
    if (this.failed) return;
    this.failed = true;
    this.pause();
    const what = this.src.manifest || this.src.url || "";
    const read = this.files && Object.values(this.files).map((f) => f.error).find(Boolean); // (what libav calls "Could not open source file")
    const msg = (e && e.message ? e.message : e) + (read ? " (" + (read.message || read) + ")" : "");
    try { console.info("[Classic Layout for Reddit] the add-on's video player couldn't play " + what.slice(0, 120) + ": " + msg); } catch (x) { /* no console */ }
    this.state("failed");
    if (this.hooks.onError) this.hooks.onError(e);
  }
  // no sound to hear: muted, or none in the file
  silent() {
    return this.video.muted || (!!this.v && !this.a);
  }
  // let the decoder go (its memory with it); the next play loads it again and goes on from here
  unload() {
    if (!this.libav) return;
    this.gen++;
    try { this.libav.terminate(); } catch (e) { /* gone */ }
    this.libav = null;
    this.files = null;
    this.v = this.a = null;
    this.vq = [];
    this.audioKept = [];
    this.audioEnd = 0;
    this.eof = false;
    this.seeking = false;
    this.loading = null;
    this.chain = Promise.resolve();
    this.reload = true;
  }
  // (as the IntersectionObserver last said, or measured now if it hasn't yet)
  onScreen() {
    if (this.visible === undefined) {
      const r = this.video.getBoundingClientRect();
      this.visible = (r.width > 0 || r.height > 0) && r.bottom > -200 && r.top < innerHeight + 200;
    }
    return this.visible;
  }
  destroy() {
    this.destroyed = true;
    this.pause();
    this.gen++;
    this.vq = [];
    this.audioKept = [];
    if (this.actx) this.actx.close().catch(() => {});
    this.actx = null;
    if (this.libav) { try { this.libav.terminate(); } catch (e) { /* gone */ } }
    this.libav = null; // (its memory goes with it)
    players.delete(this);
  }
}

// A video that's left the page gives its decoder's memory back.
setInterval(() => players.forEach((p) => { if (!p.video.isConnected) p.destroy(); }), 10000);

// Before `p` loads a decoder: with MAX_LOADED loaded already, the one played longest ago among
// the paused ones lets its go.
function makeRoom(p) {
  const loaded = Array.from(players).filter((q) => q !== p && q.libav);
  if (loaded.length < MAX_LOADED) return;
  const idle = loaded.filter((q) => q.paused && !q.seeking).sort((a, b) => (a.lastPlayed || 0) - (b.lastPlayed || 0));
  if (idle.length) idle[0].unload();
}

// A silent video (a GIF's) plays only while it's on screen and the tab's shown: off screen it's
// paused, and it goes on when it's back. (One with sound plays on: it's being listened to.)
const seen = typeof IntersectionObserver === "function" ? new IntersectionObserver((entries) => {
  entries.forEach((en) => {
    const p = en.target._orrSoft;
    if (!p) return;
    p.visible = en.isIntersecting && (en.boundingClientRect.width > 0 || en.boundingClientRect.height > 0);
    if (!p.visible && !p.paused && p.silent()) { p.pause(); p.autoPaused = true; }
    else if (p.visible && p.autoPaused && !document.hidden) p.play().catch(() => {});
  });
}, { rootMargin: "200px" }) : null;
document.addEventListener("visibilitychange", () => players.forEach((p) => {
  if (document.hidden && !p.paused && p.silent()) { p.pause(); p.autoPaused = true; }
  else if (!document.hidden && p.autoPaused && p.onScreen()) p.play().catch(() => {});
}));

// Make `video` play through the add-on's player. Its own play(), pause(), paused, ended,
// currentTime, duration, buffered, readyState and seeking answer for the player from now
// on (for the add-on's scripts: they're set on the add-on's view of the element).
export function attach(video, src, hooks) {
  if (video._orrSoft) return video._orrSoft;
  const p = new SoftPlayer(video, src, hooks);
  const def = (k, d) => Object.defineProperty(video, k, Object.assign({ configurable: true }, d));
  def("play", { value: () => p.play() });
  def("pause", { value: () => { p.autoPaused = false; p.pause(); } });
  def("paused", { get: () => p.paused });
  def("ended", { get: () => p.ended });
  def("currentTime", { get: () => p.time(), set: (t) => p.seek(t) });
  def("duration", { get: () => p.duration });
  def("buffered", { get: () => p.bufferedRanges() });
  def("readyState", { get: () => p.readyState });
  def("seeking", { get: () => p.seeking });
  video.addEventListener("volumechange", () => {
    p.applyVolume();
    // (sound held back by the browser until now — a click on unmute — can start)
    if (!p.paused && p.actx && p.actx.state !== "running" && !video.muted) {
      p.actx.resume().then(() => { if (!p.paused && !p.audioClock) { p.pausedAt = p.time(); p.startClock(); } }, () => {});
    }
  });
  video.addEventListener("ratechange", () => { if (!p.paused) { p.pausedAt = p.time(); p.startClock(); } });
  video._orrSoft = p;
  if (seen) seen.observe(video);
  return p;
}
