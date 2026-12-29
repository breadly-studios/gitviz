// Minimal MP4 (ISO BMFF, ISO/IEC 14496-12 and -15) muxer for one H.264 video
// track. Pure module (no DOM).
//
// Layout: ftyp, moov, mdat ("faststart": the index comes before the media, so
// players can start and seek without reading the whole file). Samples are
// AVCC (length-prefixed NAL units) as produced by WebCodecs with
// `avc: {format: "avc"}`; the sample description's avcC box is the encoder's
// decoderConfig.description, copied verbatim.
//
// Frame reordering (B-frames): samples come in decode order, each with an
// optional presentation time `pts`. Decode times are the running sum of the
// sample durations. If any pts differs from its decode time, the muxer writes
// a version 0 `ctts` (composition offsets, shifted so none is negative) and an
// edit list (`edts/elst`) whose media_time is that shift, so the first
// presented frame starts at movie time 0. This is the same layout ffmpeg
// writes and the one QuickTime and browsers play most reliably. Without
// reordering there is no ctts and no edit list.
//
// The result is a list of Uint8Array parts (header, then the sample buffers
// themselves) meant for `new Blob(parts)`, so the media is never concatenated
// into one large buffer.

export const MAX_U32 = 0xffffffff;
const MOVIE_TIMESCALE = 1000;
const DEFAULT_SAMPLES_PER_CHUNK = 30;

const enc = new TextEncoder();

// ---------- byte writer ----------

class Writer {
  constructor() {
    this.buf = new Uint8Array(256);
    this.dv = new DataView(this.buf.buffer);
    this.len = 0;
  }
  ensure(n) {
    if (this.len + n <= this.buf.length) return;
    let size = this.buf.length * 2;
    while (size < this.len + n) size *= 2;
    const next = new Uint8Array(size);
    next.set(this.buf.subarray(0, this.len));
    this.buf = next;
    this.dv = new DataView(next.buffer);
  }
  u8(v) {
    this.ensure(1);
    this.dv.setUint8(this.len, v);
    this.len += 1;
  }
  u16(v) {
    this.ensure(2);
    this.dv.setUint16(this.len, v);
    this.len += 2;
  }
  i16(v) {
    this.ensure(2);
    this.dv.setInt16(this.len, v);
    this.len += 2;
  }
  u32(v) {
    this.ensure(4);
    this.dv.setUint32(this.len, v);
    this.len += 4;
  }
  u64(v) {
    this.ensure(8);
    this.dv.setBigUint64(this.len, BigInt(v));
    this.len += 8;
  }
  bytes(b) {
    this.ensure(b.length);
    this.buf.set(b, this.len);
    this.len += b.length;
  }
  zeros(n) {
    this.ensure(n);
    this.buf.fill(0, this.len, this.len + n);
    this.len += n;
  }
  str(s) {
    this.bytes(enc.encode(s));
  }
  /** Write a box: size placeholder, type, body from `fill`, then patch the size. */
  box(type, fill) {
    const start = this.len;
    this.u32(0);
    this.str(type);
    fill(this);
    this.dv.setUint32(start, this.len - start);
  }
  /** Full box: box plus version (8 bits) and flags (24 bits). */
  full(type, version, flags, fill) {
    this.box(type, (w) => {
      w.u32(((version & 0xff) << 24) | (flags & 0xffffff));
      fill(w);
    });
  }
  done() {
    return this.buf.slice(0, this.len);
  }
}

// Unity transformation matrix (16.16 and 2.30 fixed point).
const MATRIX = [0x00010000, 0, 0, 0, 0x00010000, 0, 0, 0, 0x40000000];

// ---------- helpers ----------

/** Run-length encode an array into [[count, value], ...]. */
function runs(values) {
  const out = [];
  for (const v of values) {
    const last = out[out.length - 1];
    if (last && last[1] === v) last[0]++;
    else out.push([1, v]);
  }
  return out;
}

function validate(o) {
  const { width, height, timescale, avcC, samples } = o;
  for (const [k, v] of [
    ["width", width],
    ["height", height],
  ]) {
    if (!Number.isInteger(v) || v < 1 || v > 0xffff) throw new Error(`mp4: ${k} must be an integer from 1 to 65535, got ${v}`);
  }
  if (!Number.isInteger(timescale) || timescale < 1 || timescale > MAX_U32) throw new Error(`mp4: timescale must be a positive 32-bit integer, got ${timescale}`);
  if (!(avcC instanceof Uint8Array) || avcC.length < 7 || avcC[0] !== 1) {
    throw new Error("mp4: avcC must be an AVCDecoderConfigurationRecord (configurationVersion 1); the encoder must use avc format 'avc'");
  }
  if (!Array.isArray(samples) || samples.length === 0) throw new Error("mp4: no samples to write");
  if (samples.length > MAX_U32) throw new Error("mp4: too many samples");
  if (!samples[0].key) throw new Error("mp4: the first sample must be a keyframe");
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    if (!(s.data instanceof Uint8Array) || s.data.byteLength === 0 || s.data.byteLength > MAX_U32) throw new Error(`mp4: sample ${i} has no data or is too large`);
    if (!Number.isInteger(s.duration) || s.duration < 1 || s.duration > MAX_U32) throw new Error(`mp4: sample ${i} duration must be a positive 32-bit integer, got ${s.duration}`);
  }
  const withPts = samples.filter((s) => s.pts !== undefined).length;
  if (withPts !== 0 && withPts !== samples.length) throw new Error("mp4: pts must be given for all samples or for none");
  if (withPts) {
    const seen = new Set();
    samples.forEach((s, i) => {
      if (!Number.isSafeInteger(s.pts) || s.pts < 0) throw new Error(`mp4: sample ${i} pts must be a non-negative integer, got ${s.pts}`);
      if (seen.has(s.pts)) throw new Error(`mp4: sample ${i} repeats pts ${s.pts}`);
      seen.add(s.pts);
    });
  }
}

/**
 * Composition offsets for reordered samples, or null when presentation order
 * equals decode order. Offsets are shifted by `shift` so all are >= 0.
 * @returns {{offsets: number[], shift: number} | null}
 */
export function compositionOffsets(samples) {
  if (samples.length === 0 || samples[0].pts === undefined) return null;
  const raw = [];
  let dts = 0;
  let reordered = false;
  for (const s of samples) {
    raw.push(s.pts - dts);
    if (s.pts !== dts) reordered = true;
    dts += s.duration;
  }
  if (!reordered) return null;
  const shift = Math.max(0, -Math.min(...raw));
  const offsets = raw.map((x) => x + shift);
  if (offsets.some((x) => x > MAX_U32) || shift > 0x7fffffff) throw new Error("mp4: composition offsets are too large");
  return { offsets, shift };
}

// ---------- boxes ----------

function ftyp(w) {
  w.box("ftyp", (w) => {
    w.str("isom");
    w.u32(0x200);
    for (const b of ["isom", "iso2", "avc1", "mp41"]) w.str(b);
  });
}

/** Write a version 0 or 1 time block: creation, modification, [id/timescale], duration. */
function times(w, v1, middle, duration) {
  if (v1) {
    w.u64(0);
    w.u64(0);
    middle(w);
    w.u64(duration);
  } else {
    w.u32(0);
    w.u32(0);
    middle(w);
    w.u32(duration);
  }
}

function moov(w, o, layout) {
  const { width, height, timescale, samples } = o;
  const mediaDuration = samples.reduce((s, x) => s + x.duration, 0);
  const movieDuration = Math.round((mediaDuration / timescale) * MOVIE_TIMESCALE);
  const mv1 = movieDuration > MAX_U32;
  const md1 = mediaDuration > MAX_U32;

  w.box("moov", (w) => {
    w.full("mvhd", mv1 ? 1 : 0, 0, (w) => {
      times(w, mv1, (w) => w.u32(MOVIE_TIMESCALE), movieDuration);
      w.u32(0x00010000); // rate 1.0
      w.u16(0x0100); // volume 1.0
      w.zeros(10);
      for (const m of MATRIX) w.u32(m);
      w.zeros(24); // pre_defined
      w.u32(2); // next_track_ID
    });
    w.box("trak", (w) => {
      w.full("tkhd", mv1 ? 1 : 0, 3, (w) => {
        // flags 3: track enabled and used in the presentation
        times(
          w,
          mv1,
          (w) => {
            w.u32(1); // track_ID
            w.u32(0); // reserved
          },
          movieDuration,
        );
        w.zeros(8);
        w.u16(0); // layer
        w.u16(0); // alternate_group
        w.u16(0); // volume: 0 for video
        w.u16(0);
        for (const m of MATRIX) w.u32(m);
        w.u32(width * 65536);
        w.u32(height * 65536);
      });
      if (layout.comp) {
        // One edit: play the whole presented duration, starting at the
        // composition time of the first presented frame.
        w.box("edts", (w) => {
          w.full("elst", mv1 ? 1 : 0, 0, (w) => {
            w.u32(1);
            if (mv1) {
              w.u64(movieDuration);
              w.u64(layout.comp.shift);
            } else {
              w.u32(movieDuration);
              w.u32(layout.comp.shift); // media_time, non-negative here
            }
            w.u16(1); // media_rate 1.0
            w.u16(0);
          });
        });
      }
      w.box("mdia", (w) => {
        w.full("mdhd", md1 ? 1 : 0, 0, (w) => {
          times(w, md1, (w) => w.u32(timescale), mediaDuration);
          w.u16(0x55c4); // language "und" (packed ISO-639-2/T)
          w.u16(0);
        });
        w.full("hdlr", 0, 0, (w) => {
          w.u32(0);
          w.str("vide");
          w.zeros(12);
          w.str("VideoHandler\0");
        });
        w.box("minf", (w) => {
          w.full("vmhd", 0, 1, (w) => w.zeros(8)); // graphicsmode + opcolor
          w.box("dinf", (w) => {
            w.full("dref", 0, 0, (w) => {
              w.u32(1);
              w.full("url ", 0, 1, () => {}); // flag 1: media is in this file
            });
          });
          stbl(w, o, layout);
        });
      });
    });
  });
}

function stbl(w, o, layout) {
  const { width, height, avcC, samples } = o;
  w.box("stbl", (w) => {
    w.full("stsd", 0, 0, (w) => {
      w.u32(1);
      w.box("avc1", (w) => {
        w.zeros(6);
        w.u16(1); // data_reference_index
        w.zeros(16); // pre_defined, reserved, pre_defined[3]
        w.u16(width);
        w.u16(height);
        w.u32(0x00480000); // 72 dpi
        w.u32(0x00480000);
        w.u32(0);
        w.u16(1); // frame_count
        w.zeros(32); // compressorname
        w.u16(0x0018); // depth
        w.i16(-1);
        w.box("avcC", (w) => w.bytes(avcC));
      });
    });
    const tts = runs(samples.map((s) => s.duration));
    w.full("stts", 0, 0, (w) => {
      w.u32(tts.length);
      for (const [count, delta] of tts) {
        w.u32(count);
        w.u32(delta);
      }
    });
    if (layout.comp) {
      const ct = runs(layout.comp.offsets);
      w.full("ctts", 0, 0, (w) => {
        w.u32(ct.length);
        for (const [count, offset] of ct) {
          w.u32(count);
          w.u32(offset);
        }
      });
    }
    const keys = [];
    samples.forEach((s, i) => s.key && keys.push(i + 1));
    w.full("stss", 0, 0, (w) => {
      w.u32(keys.length);
      for (const k of keys) w.u32(k);
    });
    const sc = runs(layout.chunks.map((c) => c.count));
    w.full("stsc", 0, 0, (w) => {
      w.u32(sc.length);
      let first = 1;
      for (const [n, per] of sc) {
        w.u32(first);
        w.u32(per);
        w.u32(1); // sample_description_index
        first += n;
      }
    });
    w.full("stsz", 0, 0, (w) => {
      w.u32(0); // sizes vary
      w.u32(samples.length);
      for (const s of samples) w.u32(s.data.byteLength);
    });
    if (layout.co64) {
      w.full("co64", 0, 0, (w) => {
        w.u32(layout.chunks.length);
        for (const c of layout.chunks) w.u64(layout.base + c.offset);
      });
    } else {
      w.full("stco", 0, 0, (w) => {
        w.u32(layout.chunks.length);
        for (const c of layout.chunks) w.u32(layout.base + c.offset);
      });
    }
  });
}

// ---------- public API ----------

/**
 * Build an MP4 file.
 * @param {object} o
 * @param {number} o.width   coded width in pixels
 * @param {number} o.height  coded height in pixels
 * @param {number} o.timescale  media ticks per second (for example 90000)
 * @param {Uint8Array} o.avcC   decoderConfig.description from the encoder
 * @param {{data: Uint8Array, duration: number, key: boolean, pts?: number}[]} o.samples  in decode order;
 *   pts (presentation time in timescale ticks, first presented frame at 0) for all samples or none
 * @param {number} [o.samplesPerChunk]  samples per chunk (default 30)
 * @param {boolean} [o.co64]  force 64-bit chunk offsets (used automatically above 4 GiB)
 * @param {boolean} [o.largeMdat]  force a 64-bit mdat size (used automatically above 4 GiB)
 * @param {number} [o.limit]  largest value a 32-bit field may hold (default MAX_U32); lowered only by tests
 * @returns {Uint8Array[]} parts in file order; the sample buffers are passed through
 */
export function muxMp4(o) {
  validate(o);
  const comp = compositionOffsets(o.samples);
  const per = Math.max(1, Math.floor(o.samplesPerChunk ?? DEFAULT_SAMPLES_PER_CHUNK));
  const chunks = [];
  let mediaBytes = 0;
  for (let i = 0; i < o.samples.length; i += per) {
    const chunk = { offset: mediaBytes, count: Math.min(per, o.samples.length - i) };
    for (let k = i; k < i + chunk.count; k++) mediaBytes += o.samples[k].data.byteLength;
    chunks.push(chunk);
  }
  const limit = o.limit ?? MAX_U32;
  const largeMdat = !!o.largeMdat || mediaBytes + 8 > limit;
  const mdatHeader = largeMdat ? 16 : 8;

  const head = new Writer();
  ftyp(head);
  const ftypLen = head.len;

  // moov's size does not depend on the offset values, only on stco vs co64.
  // Measure it once with base 0, then decide and write it for real.
  const measure = (co64) => {
    const w = new Writer();
    moov(w, o, { chunks, base: 0, co64, comp });
    return w.len;
  };
  let co64 = !!o.co64;
  let base = ftypLen + measure(co64) + mdatHeader;
  if (!co64 && base + mediaBytes > limit) {
    co64 = true;
    base = ftypLen + measure(true) + mdatHeader;
  }
  moov(head, o, { chunks, base, co64, comp });

  if (largeMdat) {
    head.u32(1);
    head.str("mdat");
    head.u64(mdatHeader + mediaBytes);
  } else {
    head.u32(mdatHeader + mediaBytes);
    head.str("mdat");
  }
  if (head.len !== base) throw new Error("mp4: internal error, header size changed");
  return [head.done(), ...o.samples.map((s) => s.data)];
}
