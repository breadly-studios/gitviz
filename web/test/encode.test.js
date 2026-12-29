import { test } from "node:test";
import assert from "node:assert/strict";
import { encodeVideo, finishStream, makeYield, MAX_QUEUE, YIELD_MS } from "../js/encode.js";
import { encoderConfig, TIMESCALE } from "../js/exportplan.js";
import { muxMp4 } from "../js/mp4.js";
import { createHash } from "node:crypto";
import { concat, parse, expand } from "./bmff.js";

const AVCC = Uint8Array.from([1, 0x64, 0, 0x1f, 0xff, 0xe1, 0, 0]);
const SPS = [0x67, 0x64, 0x00, 0x1f, 0b10101100, 0xd9, 0x40, 0x50];
const PPS = [0x68, 0xeb, 0xe3, 0xcb];
const SC = [0, 0, 0, 1];

/** Fake WebCodecs pair. Chunks come out asynchronously, like the real encoder. */
/**
 * Options: ipbb (emit I P B B decode order: P before the two B-frames it
 * follows), dupAt / dropAt / nanAt (frame index), jitter (+-1 us timestamps),
 * annexb (true: Annex B with SPS/PPS in keyframes; "nosps": without them; both
 * without a description).
 */
function fakes({ ipbb = false, dupAt = -1, dropAt = -1, nanAt = -1, jitter = false, annexb = false, failAt = -1, noDescription = false, changeDescription = false, flushError = null, padTail = false, restampLast = false, floorTs = false, fps = 30, shift = 0, shiftMode = "duration", shiftFrom = 0 } = {}) {
  // shift: k frames added to output timestamps from frame shiftFrom on, as Firefox on
  //   Windows 11 did with k = 1. shiftMode: "duration" (input ts + k * input duration),
  //   "floor" or "round" ((i + k) * 1e6 / fps).
  // padTail: after the last frame, emit one extra chunk stamped last input
  //   timestamp + last input duration (what the reported Firefox run looked like).
  // restampLast: N, the frame count; frame N-1 gets that timestamp instead (one slot missing).
  // floorTs: stamp output as floor(i * 1e6 / fps) instead of the input value.
  const stats = { openFrames: 0, maxQueue: 0, configured: null, closed: false, keyRequests: [], submitted: [], emitted: 0 };
  class Frame {
    constructor(src, init) {
      this.src = src;
      this.timestamp = init.timestamp;
      this.duration = init.duration;
      this.payload = src.drawn;
      stats.openFrames++;
    }
    close() {
      stats.openFrames--;
    }
  }
  class Encoder {
    constructor({ output, error }) {
      this.output = output;
      this.error = error;
      this.queue = [];
      this.state = "unconfigured";
      this.n = 0;
      this.hold = [];
    }
    get encodeQueueSize() {
      return this.queue.length;
    }
    configure(cfg) {
      stats.configured = cfg;
      this.state = "configured";
    }
    encode(frame, opts) {
      if (this.state !== "configured") throw new Error("not configured");
      stats.keyRequests.push(!!opts?.keyFrame);
      stats.submitted.push(frame.timestamp);
      this.last = { ts: frame.timestamp, dur: frame.duration };
      this.queue.push({ ts: frame.timestamp, key: !!opts?.keyFrame, payload: frame.payload });
      stats.maxQueue = Math.max(stats.maxQueue, this.queue.length);
      setTimeout(() => this.drain(1), 0);
    }
    drain(max) {
      for (let k = 0; k < max && this.queue.length && this.state === "configured"; k++) {
        const f = this.queue.shift();
        const i = this.n++;
        if (i === failAt) {
          this.error(new DOMException("encoder exploded", "EncodingError"));
          this.state = "closed";
          return;
        }
        f.i = i;
        if (i === dropAt) continue;
        if (!ipbb) this.emit(f);
        else if (f.key) {
          for (const h of this.hold.splice(0)) this.emit(h);
          this.emit(f);
        } else {
          this.hold.push(f);
          if (this.hold.length === 3) {
            const [b1, b2, p] = this.hold.splice(0);
            for (const h of [p, b1, b2]) this.emit(h);
          }
        }
      }
    }
    emit(f) {
      const i = f.i;
      const nal = [f.key ? 0x65 : 0x41, f.payload & 0xff];
      const data = Uint8Array.from(
        annexb ? [...(f.key && annexb === true ? [...SC, ...SPS, ...SC, ...PPS] : []), ...SC, ...nal] : [0, 0, 0, 2, ...nal],
      );
      let ts = floorTs ? Math.floor((i * 1e6) / fps) : f.ts;
      if (shift && i >= shiftFrom) ts = shiftMode === "duration" ? ts + shift * Math.round(1e6 / fps) : Math[shiftMode](((i + shift) * 1e6) / fps);
      if (restampLast && i === restampLast - 1) ts = Math.round(((restampLast - 1) * 1e6) / fps) + Math.round(1e6 / fps);
      stats.emitted++;
      if (i === dupAt) ts = f.ts - 33333;
      if (i === nanAt) ts = NaN;
      if (jitter) ts += i % 2 ? 1 : -1 * (i > 0);
      const meta = f.key && !noDescription && !annexb ? { decoderConfig: { description: changeDescription && i > 0 ? Uint8Array.from([1, 9, 9, 9, 9, 9, 9]) : AVCC.buffer.slice(0) } } : undefined;
      this.output({ type: f.key ? "key" : "delta", timestamp: ts, byteLength: data.length, copyTo: (dst) => dst.set(data) }, meta);
    }
    async flush() {
      await new Promise((r) => setTimeout(r, 0));
      this.drain(Infinity);
      for (const h of this.hold.splice(0)) this.emit(h);
      if (padTail && this.state === "configured") this.emit({ i: -2, ts: this.last.ts + this.last.dur, key: false, payload: 0xee });
      if (flushError) throw flushError;
      if (this.state === "closed") throw new DOMException("closed", "InvalidStateError");
    }
    close() {
      stats.closed = true;
      this.state = "closed";
      this.queue = [];
    }
  }
  return { Encoder, Frame, stats };
}

function run(f, extra = {}) {
  const source = { drawn: -1 };
  const drawnOrder = [];
  const progress = [];
  let clock = 0;
  const p = encodeVideo({
    Encoder: f.Encoder,
    Frame: f.Frame,
    source,
    config: encoderConfig("avc1.64001f", 1280, 720, 30, 5e6),
    frames: 130,
    fps: 30,
    renderFrame: (i) => {
      source.drawn = i;
      drawnOrder.push(i);
    },
    onProgress: (d, t) => progress.push([d, t]),
    now: () => (clock += 7),
    ...extra,
  });
  return { p, drawnOrder, progress };
}

test("encodes every frame in order, keyframe every 2 s, and muxes an MP4", async () => {
  const f = fakes();
  const { p, drawnOrder, progress } = run(f);
  const r = await p;
  assert.deepEqual(
    drawnOrder,
    Array.from({ length: 130 }, (_, i) => i),
  );
  assert.equal(r.samples, 130);
  assert.equal(r.keyframes, 3);
  assert.deepEqual(
    f.stats.keyRequests.flatMap((k, i) => (k ? [i] : [])),
    [0, 60, 120],
  );
  assert.equal(f.stats.configured.avc.format, "avc");
  assert.equal(f.stats.openFrames, 0, "every VideoFrame is closed");
  assert.equal(f.stats.closed, true, "encoder released");
  assert.deepEqual(progress.at(-1), [130, 130]);
  const bytes = concat(r.parts);
  assert.equal(String.fromCharCode(...bytes.slice(4, 8)), "ftyp");
  // The last sample's payload byte identifies frame 129.
  assert.equal(bytes.at(-1), 129);
  assert.equal(r.bytes, 130 * 6);
  assert.equal(TIMESCALE / 30, 3000);
});

test("waits for the encoder queue (backpressure)", async () => {
  const f = fakes();
  // A frozen clock never triggers the time-based yield, so only backpressure yields.
  const r = await run(f, { now: () => 0 }).p;
  assert.equal(f.stats.maxQueue, MAX_QUEUE + 1, "the loop waited as soon as the queue was over the limit");
  assert.equal(r.samples, 130);
});

test("progress keeps coming while a slow encoder holds the loop up", async () => {
  const f = fakes();
  // Time passes only while the loop waits for the encoder: drawing is fast, encoding is
  // slow. In Firefox the progress bar stood still for the whole export that way.
  let clock = 0;
  const yieldToUi = () => {
    clock += YIELD_MS;
    return new Promise((r) => setTimeout(r, 0));
  };
  const { p, progress } = run(f, { now: () => clock, yieldToUi });
  await p;
  const steps = [0, ...progress.map(([d]) => d)].map((d, i, a) => (i ? d - a[i - 1] : 0));
  assert.ok(steps.every((n) => n >= 0), "never goes back");
  assert.ok(Math.max(...steps) <= 2 * (MAX_QUEUE + 1), `reported at ${progress.map(([d]) => d).join(", ")}`);
  assert.deepEqual(progress.at(-1), [130, 130]);
});

test("cancel stops early, rejects with AbortError and releases everything", async () => {
  const f = fakes();
  const ac = new AbortController();
  const { p, drawnOrder } = run(f, { signal: ac.signal, onProgress: (d) => d > 20 && ac.abort() });
  await assert.rejects(p, (e) => e.name === "AbortError");
  assert.ok(drawnOrder.length < 130);
  assert.equal(f.stats.closed, true);
  assert.equal(f.stats.openFrames, 0);
});

test("an encoder error rejects the export with that error", async () => {
  const f = fakes({ failAt: 10 });
  await assert.rejects(run(f).p, /encoder exploded/);
  assert.equal(f.stats.openFrames, 0);
});

test("reordered output (B-frames) is muxed with presentation times", async () => {
  const r = await run(fakes({ ipbb: true })).p;
  assert.equal(r.samples, 130);
  assert.equal(r.reordered, true);
  assert.equal(r.keyframes, 3);
  const text = new TextDecoder("latin1").decode(concat(r.parts).slice(0, 4000));
  assert.ok(text.includes("ctts") && text.includes("elst"));
});

test("finishStream maps reordered timestamps to frame slots", () => {
  const ts = [0, 3, 1, 2].map((k) => Math.round((k * 1e6) / 30));
  const chunks = ts.map((t, i) => ({ data: Uint8Array.from([0, 0, 0, 2, i ? 0x41 : 0x65, i]), timestamp: t, key: i === 0 }));
  const s = finishStream({ chunks, description: AVCC, frames: 4, fps: 30 });
  assert.deepEqual(
    s.samples.map((x) => x.pts),
    [0, 3, 1, 2].map((k) => k * (TIMESCALE / 30)),
  );
  assert.equal(s.reordered, true);
  assert.equal(s.format, "avc");
});

test("+-1 microsecond timestamp rounding is tolerated", async () => {
  const r = await run(fakes({ jitter: true, ipbb: true })).p;
  assert.equal(r.samples, 130);
});

test("a dropped frame, a duplicated timestamp or a bad timestamp fails with a full diagnosis", async () => {
  await assert.rejects(run(fakes({ dropAt: 7 })).p, /received 129 chunks for 130 frames submitted at 30 fps; slots 0\.\.129; missing 1 \(7\); duplicated none/);
  await assert.rejects(run(fakes({ dupAt: 7 })).p, /received 130 chunks .*missing 1 \(7\); duplicated 1 \(6\)/);
  await assert.rejects(run(fakes({ nanAt: 7 })).p, /invalid 1 \(NaN\)/);
  const k = (timestamp) => ({ data: Uint8Array.from([0, 0, 0, 2, 0x65, 0]), timestamp, key: true });
  assert.throws(() => finishStream({ chunks: [k(500)], description: AVCC, frames: 1, fps: 30 }), /not on a frame boundary 1 \(500 \u00b5s\)/);
  assert.throws(() => finishStream({ chunks: [k(0), k(1e6)], description: AVCC, frames: 2, fps: 30 }), /slots 0\.\.30; missing 1 \(1\); duplicated none; out of range 1 \(1000000 \u00b5s = slot 30\)/);
});

// ---------- Report from Firefox on Windows 11: every timestamp one frame late ----------
// "received 1412 chunks for 1412 frames submitted at 30 fps; slots 1..1412;
//  missing 1 (0); ... out of range 1 (47066666 us = slot 1412)"

test("the loop submits exactly the planned frames with the planned timestamps", async () => {
  for (const [fps, frames] of [[30, 1412], [30, 1], [30, 3], [60, 1412], [60, 7], [30, 61], [60, 121]]) {
    const f = fakes({ fps });
    const r = await run(f, { fps, frames, config: encoderConfig("avc1.64001f", 1280, 720, fps, 5e6), now: () => 0 }).p;
    assert.equal(f.stats.submitted.length, frames, `${frames} @ ${fps}`);
    assert.deepEqual(f.stats.submitted, Array.from({ length: frames }, (_, i) => Math.round((i * 1e6) / fps)));
    assert.equal(r.samples, frames);
    assert.equal(r.submitted, frames);
  }
});

/** Presentation times (in ticks) of every sample in a muxed file, after the edit list. */
function presented(parts) {
  const m = parse(parts);
  const d = m.stts[0][1];
  const offsets = m.ctts ? expand(m.ctts) : m.sizes.map(() => 0);
  const shift = m.elst ? m.elst.entries[0].mediaTime : 0;
  return { m, pts: offsets.map((o, i) => i * d + o - shift) };
}

function quiet(fn) {
  const warn = console.warn;
  const warnings = [];
  console.warn = (...a) => warnings.push(a.join(" "));
  return fn().finally(() => (console.warn = warn)).then((r) => ({ r, warnings }));
}

for (const ipbb of [false, true]) {
  for (const shiftMode of ["duration", "floor", "round"]) {
    test(`The reported case: 1412 frames at 30 fps stamped one frame late (${shiftMode}${ipbb ? ", B-frames" : ""}) are normalized`, async () => {
      const frames = 1412;
      const { r, warnings } = await quiet(() => run(fakes({ ipbb, shift: 1, shiftMode }), { frames, now: () => 0 }).p);
      assert.equal(r.samples, frames);
      assert.equal(r.offset, 1);
      assert.match(warnings.join("\n"), /timestamps are offset by \+1 frame/);
      const { m, pts } = presented(r.parts);
      assert.deepEqual([...pts].sort((a, b) => a - b), Array.from({ length: frames }, (_, i) => i * 3000), "presentation starts at 0, one per frame");
      assert.equal(m.mdhd.duration, frames * 3000);
      assert.equal(m.mvhd.duration, Math.round((frames / 30) * 1000));
      // Same bytes as an encoder that stamps correctly.
      const plain = await run(fakes({ ipbb }), { frames, now: () => 0 }).p;
      assert.deepEqual(concat(r.parts), concat(plain.parts));
    });
  }
}

test("the same shift at 60 fps with B-frames, and a shift of -1 frame, are normalized", async () => {
  const cfg60 = encoderConfig("avc1.640020", 1280, 720, 60, 5e6);
  const a = await quiet(() => run(fakes({ ipbb: true, shift: 1, fps: 60 }), { fps: 60, frames: 1413, config: cfg60, now: () => 0 }).p);
  assert.equal(a.r.offset, 1);
  const pa = presented(a.r.parts);
  assert.equal(Math.min(...pa.pts), 0);
  assert.equal(pa.m.mdhd.duration, 1413 * 1500);
  const b = await quiet(() => run(fakes({ ipbb: true, shift: -1, shiftMode: "round" }), { frames: 130, now: () => 0 }).p);
  assert.equal(b.r.offset, -1);
  assert.match(b.warnings.join("\n"), /offset by -1 frame/);
  const plain = await run(fakes({ ipbb: true }), { frames: 130, now: () => 0 }).p;
  assert.deepEqual(concat(b.r.parts), concat(plain.parts));
});

test("base-0 output is byte-identical to the build before normalization (golden hash)", () => {
  const order = [];
  for (let g = 0; g < 130; g += 60) {
    const end = Math.min(130, g + 60);
    order.push(g);
    let k = g + 1;
    while (k < end) {
      const p = Math.min(k + 2, end - 1);
      order.push(p);
      for (let b = k; b < p; b++) order.push(b);
      k = p + 1;
    }
  }
  const chunks = order.map((s) => ({ data: Uint8Array.from([0, 0, 0, 2, s % 60 ? 0x41 : 0x65, s & 255]), timestamp: Math.round((s * 1e6) / 30), key: s % 60 === 0 }));
  const r = finishStream({ chunks, description: AVCC, frames: 130, fps: 30 });
  assert.equal(r.offset, 0);
  const h = createHash("sha256");
  for (const p of muxMp4({ width: 1280, height: 720, timescale: TIMESCALE, avcC: r.avcC, samples: r.samples })) h.update(p);
  // Computed with commit 01e4401, before the offset normalization existed.
  assert.equal(h.digest("hex"), "e0c47db85d3f700a3b3cbb10840f44929fc0a92b66d8bc5424f4e92a0c421eeb");
});

test("a partly shifted stream, an extra chunk or a re-stamped last frame still fails with the full diagnosis", async () => {
  await assert.rejects(run(fakes({ shift: 1, shiftFrom: 700 }), { frames: 1412, now: () => 0 }).p, /received 1412 chunks for 1412 frames submitted at 30 fps; slots 0\.\.1412; missing 1 \(700\); duplicated none; out of range 1 \(47066666 µs = slot 1412\)/);
  await assert.rejects(run(fakes({ padTail: true }), { frames: 1412, now: () => 0 }).p, /received 1413 chunks for 1412 frames/);
  await assert.rejects(run(fakes({ padTail: true, shift: 1 }), { frames: 1412, now: () => 0 }).p, /received 1413 chunks for 1412 frames/);
  await assert.rejects(run(fakes({ restampLast: 1412 }), { frames: 1412, now: () => 0 }).p, /received 1412 chunks for 1412 frames submitted at 30 fps; slots 0\.\.1412; missing 1 \(1411\); duplicated none; out of range 1 \(47066666 µs = slot 1412\)/);
  await assert.rejects(run(fakes({ shift: 1, dropAt: 5 }), { frames: 130, now: () => 0 }).p, /received 129 chunks/);
  await assert.rejects(run(fakes({ shift: 1, dupAt: 5 }), { frames: 130, now: () => 0 }).p, /received 130 chunks .*duplicated 1 \(4\)/);
});

test("finishStream: gaps inside a shifted run are not normalized away", () => {
  const c = (slot, key = false) => ({ data: Uint8Array.from([0, 0, 0, 2, key ? 0x65 : 0x41, slot & 255]), timestamp: Math.floor((slot * 1e6) / 30), key });
  // Slots 1, 2, 4: right count, no duplicates, but not contiguous.
  assert.throws(() => finishStream({ chunks: [c(1, true), c(2), c(4)], description: AVCC, frames: 3, fps: 30 }), /slots 1\.\.4; missing 1 \(0\); .*; gaps in the run 1 \(3\)\./);
  // Slots 1, 2, 3: contiguous, normalized.
  const warn = console.warn;
  console.warn = () => {};
  try {
    const ok = finishStream({ chunks: [c(1, true), c(3), c(2)], description: AVCC, frames: 3, fps: 30 });
    assert.equal(ok.offset, 1);
    assert.deepEqual(
      ok.samples.map((s) => s.pts / 3000),
      [0, 2, 1],
    );
  } finally {
    console.warn = warn;
  }
});

test("floor- and round-stamped timestamps both map to the right slot at 30 and 60 fps", () => {
  for (const fps of [30, 60]) {
    for (const frames of [1, 2, 3, 29, 31, 59, 61, 1411, 1412, 1413]) {
      for (const stamp of [Math.floor, Math.round, Math.ceil]) {
        const chunks = Array.from({ length: frames }, (_, i) => ({ data: Uint8Array.from([0, 0, 0, 2, i ? 0x41 : 0x65, 0]), timestamp: stamp((i * 1e6) / fps), key: i === 0 }));
        const s = finishStream({ chunks, description: AVCC, frames, fps });
        assert.equal(s.samples.length, frames);
        assert.equal(s.samples.at(-1).pts, (frames - 1) * (TIMESCALE / fps));
      }
    }
  }
});

test("floor-stamped output through the loop passes", async () => {
  const r = await run(fakes({ floorTs: true, ipbb: true }), { frames: 1412, now: () => 0 }).p;
  assert.equal(r.samples, 1412);
});

test("Annex B output without a description is converted and avcC is built from SPS/PPS", async () => {
  const r = await run(fakes({ annexb: true, ipbb: true })).p;
  assert.equal(r.format, "annexb");
  const bytes = concat(r.parts);
  const s = new TextDecoder("latin1").decode(bytes.slice(0, 4000));
  const o = s.indexOf("avcC");
  assert.ok(o > 0);
  assert.deepEqual([...bytes.slice(o + 4, o + 12)], [1, 0x64, 0x00, 0x1f, 0xff, 0xe1, 0, SPS.length]);
  // The last sample is length-prefixed, not a start code.
  assert.deepEqual([...bytes.slice(-6, -2)], [0, 0, 0, 2]);
});

test("no description and no SPS/PPS in the keyframe fails naming what is missing", async () => {
  await assert.rejects(run(fakes({ annexb: "nosps" })).p, /decoderConfig\.description \/ avcC was missing\) and its first keyframe has no SPS\/PPS/);
});

test("a description given as Annex B parameter sets is accepted", () => {
  const desc = Uint8Array.from([...SC, ...SPS, ...SC, ...PPS]);
  const chunks = [{ data: Uint8Array.from([0, 0, 0, 1, 0x65]), timestamp: 0, key: true }];
  const s = finishStream({ chunks, description: desc, frames: 1, fps: 30 });
  assert.deepEqual([...s.avcC.slice(0, 6)], [1, 0x64, 0x00, 0x1f, 0xff, 0xe1]);
});

test("missing or changing avcC is refused with a clear message", async () => {
  await assert.rejects(run(fakes({ noDescription: true })).p, /avcC/);
  await assert.rejects(run(fakes({ changeDescription: true })).p, /changed its H.264 parameters/);
});

test("a drawing error stops the export and still releases the encoder", async () => {
  const f = fakes();
  const { p } = run(f, {
    renderFrame: (i) => {
      if (i === 5) throw new Error("draw failed");
    },
  });
  await assert.rejects(p, /draw failed/);
  assert.equal(f.stats.closed, true);
});

test("a rejected flush fails the export with that error and releases the encoder", async () => {
  const f = fakes({ flushError: new DOMException("flush broke", "OperationError") });
  await assert.rejects(run(f).p, /flush broke/);
  assert.equal(f.stats.closed, true);
});

test("yields go through a MessageChannel (not throttled like setTimeout in background tabs) and the channel is closed", async () => {
  const made = [];
  class FakeChannel {
    constructor() {
      const self = { posts: 0, closed: 0 };
      made.push(self);
      this.port1 = { onmessage: null, close: () => self.closed++ };
      this.port2 = {
        postMessage: () => {
          self.posts++;
          setTimeout(() => this.port1.onmessage?.({}), 0);
        },
        close: () => self.closed++,
      };
    }
  }
  const y = makeYield(FakeChannel);
  await y.yieldToUi();
  await Promise.all([y.yieldToUi(), y.yieldToUi()]);
  y.close();
  assert.equal(made.length, 1);
  assert.equal(made[0].posts, 3);
  assert.equal(made[0].closed, 2);

  // encodeVideo uses it by default and closes it on success and on failure.
  made.length = 0;
  const ok = fakes();
  await run(ok, { MessageChannel: FakeChannel }).p;
  assert.ok(made[0].posts > 0);
  assert.equal(made[0].closed, 2);
  const bad = fakes({ failAt: 3 });
  await assert.rejects(run(bad, { MessageChannel: FakeChannel }).p);
  assert.equal(made[1].closed, 2);
});

test("without MessageChannel the yield falls back to setTimeout", async () => {
  const y = makeYield(undefined);
  await y.yieldToUi();
  y.close();
});
