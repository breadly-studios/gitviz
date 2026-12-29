// H.264 bitstream helpers for the MP4 export. Pure module (no DOM).
//
// WebCodecs is asked for AVCC output (`avc: {format: "avc"}`: length-prefixed
// NAL units plus an avcC record in decoderConfig.description). Some encoders
// may still hand out Annex B (start codes) or leave out the description, so
// the export can detect the format, convert Annex B to AVCC and build the
// avcC record from the SPS and PPS in the first keyframe.

/** NAL unit type (low 5 bits of the first byte). */
export const nalType = (nal) => nal[0] & 0x1f;

const startCodeAt = (b, i) => (b[i] === 0 && b[i + 1] === 0 && b[i + 2] === 1 ? 3 : b[i] === 0 && b[i + 1] === 0 && b[i + 2] === 0 && b[i + 3] === 1 ? 4 : 0);

/** NAL units of an Annex B buffer (views into it), without trailing zero bytes. */
export function splitAnnexB(b) {
  const nals = [];
  let start = -1;
  let i = 0;
  while (i + 2 < b.length) {
    const sc = startCodeAt(b, i);
    if (sc) {
      if (start >= 0) nals.push(b.subarray(start, i));
      i += sc;
      start = i;
    } else i++;
  }
  if (start >= 0) nals.push(b.subarray(start));
  return nals
    .map((n) => {
      let e = n.length;
      while (e > 0 && n[e - 1] === 0) e--;
      return n.subarray(0, e);
    })
    .filter((n) => n.length > 0);
}

/** NAL units of a 4-byte length-prefixed buffer, or null if the lengths do not cover it exactly. */
export function splitAvcc(b) {
  if (!b || b.length < 5) return null;
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const nals = [];
  let o = 0;
  while (o < b.length) {
    if (o + 4 > b.length) return null;
    const n = dv.getUint32(o);
    o += 4;
    if (n === 0 || o + n > b.length || (b[o] & 0x80) !== 0) return null; // forbidden_zero_bit must be 0
    nals.push(b.subarray(o, o + n));
    o += n;
  }
  return nals;
}

/**
 * "avc" (length-prefixed), "annexb" (start codes) or null (neither).
 * A buffer that starts with 00 00 01 can be a valid length prefix (a NAL of
 * 256 to 511 bytes), so exact AVCC parsing wins unless a 4-byte start code is present.
 */
export function detectFormat(b) {
  const avc = splitAvcc(b) !== null;
  const sc = b.length >= 4 ? startCodeAt(b, 0) : 0;
  if (sc === 4) return "annexb";
  if (avc) return "avc";
  if (sc === 3) return "annexb";
  return null;
}

/** Convert a sample to AVCC; AVCC input is returned unchanged. */
export function toAvcc(b, format) {
  if (format === "avc") return b;
  const nals = splitAnnexB(b);
  const out = new Uint8Array(nals.reduce((s, n) => s + 4 + n.length, 0));
  const dv = new DataView(out.buffer);
  let o = 0;
  for (const n of nals) {
    dv.setUint32(o, n.length);
    out.set(n, o + 4);
    o += 4 + n.length;
  }
  return out;
}

/** NAL units of a sample in either format. */
export function nalsOf(b, format) {
  return format === "avc" ? (splitAvcc(b) ?? []) : splitAnnexB(b);
}

// ---------- SPS parsing (only what avcC needs) ----------

/** RBSP: remove emulation prevention bytes (00 00 03 -> 00 00). */
export function rbsp(nal) {
  const out = [];
  let zeros = 0;
  for (let i = 1; i < nal.length; i++) {
    const v = nal[i];
    if (zeros >= 2 && v === 3) {
      zeros = 0;
      continue;
    }
    zeros = v === 0 ? zeros + 1 : 0;
    out.push(v);
  }
  return out;
}

class Bits {
  constructor(bytes) {
    this.b = bytes;
    this.p = 0;
  }
  bit() {
    if (this.p >= this.b.length * 8) throw new Error("SPS ends early");
    const v = (this.b[this.p >> 3] >> (7 - (this.p & 7))) & 1;
    this.p++;
    return v;
  }
  ue() {
    let zeros = 0;
    while (this.bit() === 0) if (++zeros > 31) throw new Error("bad exp-Golomb code in SPS");
    let v = 0;
    for (let i = 0; i < zeros; i++) v = (v << 1) | this.bit();
    return (1 << zeros) - 1 + v;
  }
}

const HIGH_PROFILES = new Set([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135]);

/**
 * AVCDecoderConfigurationRecord (ISO/IEC 14496-15) from the first SPS and PPS
 * in `nals`, or null if either is missing. High profiles get the chroma
 * format and bit depth extension.
 */
export function avcCFromNals(nals) {
  const sps = nals.find((n) => nalType(n) === 7);
  const pps = nals.find((n) => nalType(n) === 8);
  if (!sps || !pps || sps.length < 4) return null;
  const profile = sps[1];
  const out = [1, profile, sps[2], sps[3], 0xff, 0xe1, sps.length >> 8, sps.length & 255, ...sps, 1, pps.length >> 8, pps.length & 255, ...pps];
  if (HIGH_PROFILES.has(profile)) {
    const r = new Bits(rbsp(sps).slice(3));
    r.ue(); // seq_parameter_set_id
    const chroma = r.ue();
    if (chroma === 3) r.bit(); // separate_colour_plane_flag
    const lumaDepth = r.ue();
    const chromaDepth = r.ue();
    out.push(0xfc | (chroma & 3), 0xf8 | (lumaDepth & 7), 0xf8 | (chromaDepth & 7), 0);
  }
  return Uint8Array.from(out);
}
