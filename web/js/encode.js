// Offline encode loop for the MP4 export: render frame i, wrap it in a
// VideoFrame, encode it, collect the chunks and mux them. No DOM access; the
// WebCodecs classes and the drawing callback are passed in, so the loop can be
// tested in Node with fakes.
//
// Output is deterministic: frame i always gets timestamp i/fps no matter how
// fast the machine is. The loop yields to the event loop every few
// milliseconds (so the page can repaint and the Cancel button works) and
// waits while the encoder queue is full (backpressure). Yields use a
// MessageChannel, because browsers throttle setTimeout in background tabs to
// once a second or less, which would slow a background export about 30x.

import { muxMp4 } from "./mp4.js";
import { detectFormat, toAvcc, nalsOf, avcCFromNals, splitAnnexB } from "./avc.js";
import { isKeyFrame, frameTimestamp, sampleDuration, TIMESCALE } from "./exportplan.js";

export const MAX_QUEUE = 8; // frames waiting in the encoder before we wait
export const YIELD_MS = 30; // longest stretch of work without yielding

/**
 * A yield-to-the-event-loop function plus close(). Uses a MessageChannel when
 * available (not throttled in background tabs), else setTimeout(0).
 * @param {typeof MessageChannel} [MC]
 */
export function makeYield(MC = globalThis.MessageChannel) {
  if (typeof MC !== "function") return { yieldToUi: () => new Promise((r) => setTimeout(r, 0)), close() {} };
  const ch = new MC();
  const waiting = [];
  ch.port1.onmessage = () => waiting.shift()?.();
  return {
    yieldToUi: () =>
      new Promise((r) => {
        waiting.push(r);
        ch.port2.postMessage(0);
      }),
    close() {
      ch.port1.onmessage = null;
      ch.port1.close();
      ch.port2.close();
      for (const r of waiting.splice(0)) r();
    },
  };
}

function abortError(signal) {
  return signal?.reason instanceof Error ? signal.reason : new DOMException("Export cancelled", "AbortError");
}

function toBytes(src) {
  if (!src) return null;
  if (ArrayBuffer.isView(src)) return new Uint8Array(src.buffer.slice(src.byteOffset, src.byteOffset + src.byteLength));
  return new Uint8Array(src.slice(0));
}

/**
 * Turn the encoder's chunks (decode order) into MP4 samples. Pure; throws an
 * Error with a clear message when the stream cannot be written.
 *
 * - Encoders may reorder frames (B-frames): chunk timestamps need not rise.
 *   Each timestamp is mapped to its frame slot round(ts * fps / 1e6), with
 *   +-1 microsecond tolerance (encoders may floor or round). The slots must
 *   be exactly 0 .. frames-1: no dropped, duplicated or invented frames,
 *   which also keeps the fixed per-sample duration of 1/fps valid.
 *   chunk.duration is never used.
 * - One constant offset is accepted: Firefox on Windows 11 stamped every
 *   chunk exactly one frame late (slots 1..N for N frames). If the slots are
 *   exactly base .. base+N-1, each once, they are shifted down by base (any
 *   integer, also negative) with a console warning, and reported as offset.
 *   Gaps, duplicates, a wrong count or a partly shifted stream still fail.
 * - Samples may be AVCC (asked for) or Annex B (converted).
 * - The avcC record comes from decoderConfig.description when it is one;
 *   otherwise it is built from the SPS and PPS of the first keyframe.
 * @param {{chunks: {data: Uint8Array, timestamp: number, key: boolean}[], description: Uint8Array|null, frames: number, fps: number}} o
 *   frames: the number of frames submitted to the encoder
 * @returns {{samples: {data: Uint8Array, duration: number, key: boolean, pts: number}[], avcC: Uint8Array, format: string, reordered: boolean, offset: number}}
 *   offset: frames subtracted from the encoder's timestamps (0 when they were right)
 */
export function finishStream({ chunks, description, frames, fps }) {
  if (chunks.length === 0) throw new Error("The encoder returned no video data.");
  const check = checkSlots(chunks, frames, fps);
  if (!check.ok) throw new Error(check.message());
  const offset = check.base;
  if (offset !== 0) {
    console.warn(
      `MP4 export: the encoder's timestamps are offset by ${offset > 0 ? "+" : ""}${offset} frame${Math.abs(offset) === 1 ? "" : "s"} ` +
        `(slots ${offset}..${offset + frames - 1} for ${frames} frames); normalized to 0..${frames - 1}.`,
    );
  }
  const slot = check.slots.map((k) => k - offset);
  const reordered = slot.some((k, i) => k !== i);
  const format = detectFormat(chunks[0].data);
  if (!format) throw new Error("The encoder's output is neither length-prefixed H.264 (AVCC) nor Annex B.");
  let avcC = description && description.length >= 7 && description[0] === 1 ? description : null;
  if (!avcC && description) avcC = avcCFromNals(splitAnnexB(description)); // parameter sets with start codes
  if (!avcC) {
    const key = chunks.find((c) => c.key);
    avcC = key ? avcCFromNals(nalsOf(key.data, format)) : null;
  }
  if (!avcC) {
    throw new Error(
      `The encoder gave no H.264 configuration (decoderConfig.description / avcC was ${description ? "not usable" : "missing"}) and its first keyframe has no SPS/PPS, so no MP4 can be written.`,
    );
  }
  const d = sampleDuration(fps);
  const samples = chunks.map((c, i) => ({ data: toAvcc(c.data, format), duration: d, key: c.key, pts: slot[i] * d }));
  return { samples, avcC, format, reordered, offset };
}

const list = (items) => (items.length ? `${items.length} (${items.slice(0, 5).join(", ")}${items.length > 5 ? ", ..." : ""})` : "none");

/**
 * Map every chunk to a frame slot and collect everything that does not fit,
 * so a failure message describes the whole stream, not just the first problem.
 * Does not modify the chunks.
 * @returns {{slots: (number|null)[], base: number|null, ok: boolean, message: () => string}}
 *   slots[i]: raw slot of chunk i (null if invalid or off-boundary);
 *   ok: the slots are exactly base .. base+frames-1, each once (base may be any integer)
 */
function checkSlots(chunks, frames, fps) {
  const slots = [];
  const seen = new Set();
  const duplicated = [];
  const outOfRange = [];
  const offGrid = [];
  const invalid = [];
  let min = Infinity;
  let max = -Infinity;
  for (const c of chunks) {
    const ts = c.timestamp;
    if (!Number.isFinite(ts)) {
      invalid.push(String(ts));
      slots.push(null);
      continue;
    }
    const slot = Math.round((ts * fps) / 1_000_000);
    if (Math.abs(ts - frameTimestamp(slot, fps)) > 1) {
      offGrid.push(`${ts} \u00b5s`);
      slots.push(null);
      continue;
    }
    slots.push(slot);
    min = Math.min(min, slot);
    max = Math.max(max, slot);
    if (slot < 0 || slot >= frames) outOfRange.push(`${ts} \u00b5s = slot ${slot}`);
    if (seen.has(slot)) duplicated.push(slot);
    seen.add(slot);
  }
  const missing = [];
  for (let k = 0; k < frames; k++) if (!seen.has(k)) missing.push(k);
  const gaps = [];
  for (let k = min; k <= max && gaps.length < 6; k++) if (!seen.has(k)) gaps.push(k);
  const ok = chunks.length === frames && !invalid.length && !offGrid.length && !duplicated.length && max - min === frames - 1;
  return {
    slots,
    base: ok ? min : null,
    ok,
    message: () =>
      `The encoder's timestamps do not match the frames: received ${chunks.length} chunks for ${frames} frames submitted at ${fps} fps; ` +
      `slots ${min <= max ? `${min}..${max}` : "none"}; missing ${list(missing)}; duplicated ${list(duplicated)}; ` +
      `out of range ${list(outOfRange)}; not on a frame boundary ${list(offGrid)}; invalid ${list(invalid)}; gaps in the run ${list(gaps)}.`,
  };
}

function sameBytes(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * @param {object} o
 * @param {typeof VideoEncoder} o.Encoder
 * @param {typeof VideoFrame} o.Frame
 * @param {CanvasImageSource} o.source  canvas that renderFrame draws into
 * @param {VideoEncoderConfig} o.config  from pickConfig()
 * @param {number} o.frames  frames to render and submit (frame i gets timestamp i/fps); exactly this many are submitted
 * @param {number} o.fps
 * @param {(i: number) => void} o.renderFrame  draws output frame i into `source`
 * @param {(done: number, total: number) => void} [o.onProgress]
 * @param {AbortSignal} [o.signal]
 * @param {() => Promise<void>} [o.yieldToUi]  default: makeYield(o.MessageChannel)
 * @param {typeof MessageChannel} [o.MessageChannel]  injectable for tests
 * @param {() => number} [o.now]  milliseconds clock, only used to decide when to yield
 * @returns {Promise<{parts: Uint8Array[], bytes: number, samples: number, keyframes: number, format: string, reordered: boolean, offset: number, submitted: number, codec: string}>}
 *   format: "avc" or "annexb" (as the encoder delivered it); reordered: B-frames were present;
 *   offset: frames the encoder's timestamps were off by and normalized (see finishStream)
 */
export async function encodeVideo(o) {
  const { Encoder, Frame, source, config, frames, fps, renderFrame, onProgress = () => {}, signal } = o;
  const channel = o.yieldToUi ? null : makeYield("MessageChannel" in o ? o.MessageChannel : globalThis.MessageChannel);
  const yieldToUi = o.yieldToUi ?? channel.yieldToUi;
  const now = o.now ?? (() => performance.now());
  let samples = [];
  let description = null;
  let failure = null;
  let bytes = 0;
  let submitted = 0; // frames handed to the encoder; must equal `frames`
  const fail = (e) => {
    failure ??= e instanceof Error || e instanceof DOMException ? e : new Error(String(e));
  };

  const encoder = new Encoder({
    output(chunk, meta) {
      if (failure) return;
      const desc = toBytes(meta?.decoderConfig?.description);
      if (desc) {
        if (!description) description = desc;
        else if (!sameBytes(description, desc)) return fail(new Error("The encoder changed its H.264 parameters mid-stream; this is not supported."));
      }
      const data = new Uint8Array(chunk.byteLength);
      chunk.copyTo(data);
      bytes += data.byteLength;
      // Timestamps are checked and mapped to frame slots in finishStream; the
      // order may differ from decode order (B-frames).
      samples.push({ data, timestamp: chunk.timestamp, key: chunk.type === "key" });
    },
    error: fail,
  });

  const check = () => {
    if (signal?.aborted) throw abortError(signal);
    if (failure) throw failure;
  };

  try {
    encoder.configure(config);
    let lastYield = now();
    let lastReport = lastYield; // not lastYield: waiting for the encoder yields too, often for every frame
    const report = (done) => {
      onProgress(done, frames);
      lastReport = now();
    };
    for (let i = 0; i < frames; i++) {
      check();
      renderFrame(i);
      const frame = new Frame(source, { timestamp: frameTimestamp(i, fps), duration: frameTimestamp(1, fps) });
      try {
        encoder.encode(frame, { keyFrame: isKeyFrame(i, fps) });
        submitted++;
      } finally {
        frame.close();
      }
      while (encoder.encodeQueueSize > MAX_QUEUE) {
        if (now() - lastReport >= YIELD_MS) report(i + 1);
        await yieldToUi();
        check();
        lastYield = now();
      }
      if (now() - lastYield >= YIELD_MS || i === frames - 1) {
        report(i + 1);
        await yieldToUi();
        lastYield = now();
      }
    }
    check();
    try {
      await encoder.flush();
    } catch (e) {
      fail(e);
    }
    check();
    if (submitted !== frames) throw new Error(`Internal error: submitted ${submitted} frames, planned ${frames}.`);
    const stream = finishStream({ chunks: samples, description, frames, fps });
    samples = [];
    const keyframes = stream.samples.reduce((n, s) => n + (s.key ? 1 : 0), 0);
    const count = stream.samples.length;
    const parts = muxMp4({ width: config.width, height: config.height, timescale: TIMESCALE, avcC: stream.avcC, samples: stream.samples });
    return { parts, bytes, samples: count, keyframes, format: stream.format, reordered: stream.reordered, offset: stream.offset, submitted, codec: config.codec };
  } finally {
    channel?.close();
    samples = [];
    if (encoder.state !== "closed") {
      try {
        encoder.close();
      } catch (e) {
        console.warn("Closing the video encoder failed:", e);
      }
    }
  }
}
