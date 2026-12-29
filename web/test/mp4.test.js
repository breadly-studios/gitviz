import { test } from "node:test";
import assert from "node:assert/strict";
import { muxMp4, MAX_U32 } from "../js/mp4.js";
import { concat, fourcc, find, parse, chunkSizes, expand } from "./bmff.js";

// ---------- synthetic input ----------

const FAKE_AVCC = Uint8Array.from([1, 0x64, 0, 0x28, 0xff, 0xe1, 0, 4, 0x67, 0x64, 0, 0x28, 1, 0, 2, 0x68, 0xee]);

function sample(i, key) {
  // A length-prefixed fake NAL unit whose payload identifies the sample.
  const n = 5 + (i % 7) * 3;
  const d = new Uint8Array(4 + n);
  new DataView(d.buffer).setUint32(0, n);
  d[4] = key ? 0x65 : 0x41;
  for (let j = 5; j < d.length; j++) d[j] = (i * 31 + j) & 0xff;
  return d;
}

function samples(n, keyEvery, duration = 3000) {
  return Array.from({ length: n }, (_, i) => ({ data: sample(i, i % keyEvery === 0), duration, key: i % keyEvery === 0 }));
}

const BASE = { width: 1280, height: 720, timescale: 90000, avcC: FAKE_AVCC };

// ---------- tests ----------

test("layout: ftyp, then moov, then mdat (faststart), boxes nest with exact sizes", () => {
  const m = parse(muxMp4({ ...BASE, samples: samples(10, 4) }));
  assert.deepEqual(
    m.top.map((b) => b.type),
    ["ftyp", "moov", "mdat"],
  );
  const ftyp = m.top[0];
  assert.equal(fourcc(m.bytes, ftyp.bodyStart), "isom");
  const brands = [];
  for (let o = ftyp.bodyStart + 8; o < ftyp.end; o += 4) brands.push(fourcc(m.bytes, o));
  assert.ok(brands.includes("isom") && brands.includes("avc1"));
  assert.deepEqual(
    find(m.top, "moov").children.map((b) => b.type),
    ["mvhd", "trak"],
  );
  assert.deepEqual(
    find(m.top, "moov/trak/mdia/minf").children.map((b) => b.type),
    ["vmhd", "dinf", "stbl"],
  );
  assert.deepEqual(m.stblKids, ["stsd", "stts", "stss", "stsc", "stsz", "stco"]);
  assert.equal(m.hdlr, "vide");
});

test("sample description holds avc1 with the encoder's avcC verbatim", () => {
  const m = parse(muxMp4({ ...BASE, samples: samples(3, 1) }));
  assert.equal(m.stsdEntries, 1);
  assert.equal(m.avc1.type, "avc1");
  assert.equal(m.avc1.width, 1280);
  assert.equal(m.avc1.height, 720);
  assert.equal(m.avcC.type, "avcC");
  assert.deepEqual([...m.avcC.payload], [...FAKE_AVCC]);
  assert.equal(m.tkhd.width, 1280);
  assert.equal(m.tkhd.height, 720);
  assert.equal(m.tkhd.flags & 3, 3, "track enabled and in movie");
  assert.equal(m.tkhd.trackId, 1);
  assert.equal(m.mvhd.nextTrack, 2);
});

test("timing: stts run-lengths, duration and timescales", () => {
  const s = samples(95, 60, 1500);
  s[94].duration = 3000; // a different last duration gives a second stts run
  const m = parse(muxMp4({ ...BASE, samples: s }));
  assert.deepEqual(m.stts, [
    [94, 1500],
    [1, 3000],
  ]);
  assert.equal(m.mdhd.timescale, 90000);
  assert.equal(m.mdhd.duration, 94 * 1500 + 3000);
  assert.equal(m.mvhd.timescale, 1000);
  assert.equal(m.mvhd.duration, Math.round(((94 * 1500 + 3000) / 90000) * 1000));
  assert.equal(m.tkhd.duration, m.mvhd.duration);
  assert.equal(m.mdhd.lang, 0x55c4, "language 'und'");
});

test("keyframes: stss lists exactly the key samples (1-based)", () => {
  const m = parse(muxMp4({ ...BASE, samples: samples(130, 60) }));
  assert.deepEqual(m.stss, [1, 61, 121]);
});

test("sizes and chunk offsets point at each sample's bytes inside mdat", () => {
  for (const chunk of [1, 7, 30, 1000]) {
    const s = samples(100, 30);
    const m = parse(muxMp4({ ...BASE, samples: s, samplesPerChunk: chunk }));
    assert.deepEqual(
      m.sizes,
      s.map((x) => x.data.byteLength),
    );
    const per = chunkSizes(m.stsc, m.offsets.length);
    assert.equal(
      per.reduce((a, b) => a + b, 0),
      s.length,
      `chunk=${chunk}: stsc covers every sample`,
    );
    const mdat = m.top[2];
    let i = 0;
    for (let c = 0; c < m.offsets.length; c++) {
      let o = m.offsets[c];
      for (let k = 0; k < per[c]; k++, i++) {
        assert.ok(o >= mdat.bodyStart && o + m.sizes[i] <= mdat.end, "sample lies inside mdat");
        assert.deepEqual(m.bytes.slice(o, o + m.sizes[i]), s[i].data, `chunk=${chunk} sample ${i}`);
        o += m.sizes[i];
      }
    }
    assert.ok(m.offsets[0] > find(m.top, "moov").end, "moov is before the media data");
  }
});

test("co64 is used when forced, and offsets still point at the right bytes", () => {
  const s = samples(20, 10);
  const m = parse(muxMp4({ ...BASE, samples: s, samplesPerChunk: 3, co64: true }));
  assert.equal(m.co64, true);
  assert.ok(!m.stblKids.includes("stco"));
  const per = chunkSizes(m.stsc, m.offsets.length);
  let i = 0;
  for (let c = 0; c < m.offsets.length; c++) {
    let o = m.offsets[c];
    for (let k = 0; k < per[c]; k++, i++) {
      assert.deepEqual(m.bytes.slice(o, o + m.sizes[i]), s[i].data);
      o += m.sizes[i];
    }
  }
});

test("a 64-bit mdat header is used when forced and parses correctly", () => {
  const s = samples(5, 5);
  const m = parse(muxMp4({ ...BASE, samples: s, largeMdat: true }));
  const mdat = m.top[2];
  assert.equal(mdat.header, 16);
  assert.equal(m.bytes.length, mdat.end);
  assert.deepEqual(m.bytes.slice(m.offsets[0], m.offsets[0] + m.sizes[0]), s[0].data);
});

test("output is a list of parts and the samples are not copied into one buffer", () => {
  const s = samples(4, 2);
  const parts = muxMp4({ ...BASE, samples: s });
  assert.equal(parts.length, 1 + s.length);
  for (const x of s) assert.ok(parts.includes(x.data), "sample buffers are passed through");
});

test("deterministic: same input gives identical bytes", () => {
  const a = concat(muxMp4({ ...BASE, samples: samples(50, 10) }));
  const b = concat(muxMp4({ ...BASE, samples: samples(50, 10) }));
  assert.deepEqual(a, b);
});

test("invalid input is rejected with a clear error", () => {
  assert.throws(() => muxMp4({ ...BASE, samples: [] }), /no samples/);
  assert.throws(() => muxMp4({ ...BASE, avcC: Uint8Array.from([0, 0, 0, 1]), samples: samples(2, 1) }), /avcC/);
  assert.throws(() => muxMp4({ ...BASE, avcC: null, samples: samples(2, 1) }), /avcC/);
  assert.throws(() => muxMp4({ ...BASE, width: 0, samples: samples(2, 1) }), /width/);
  assert.throws(() => muxMp4({ ...BASE, timescale: 0, samples: samples(2, 1) }), /timescale/);
  const bad = samples(2, 1);
  bad[1].duration = 0;
  assert.throws(() => muxMp4({ ...BASE, samples: bad }), /duration/);
  const nokey = samples(2, 1);
  nokey[0].key = false;
  assert.throws(() => muxMp4({ ...BASE, samples: nokey }), /keyframe/);
});

test("MAX_U32 is the 32-bit limit", () => {
  assert.equal(MAX_U32, 0xffffffff);
});

test("a single-sample file is valid", () => {
  const s = samples(1, 1);
  const m = parse(muxMp4({ ...BASE, samples: s }));
  assert.deepEqual(m.stts, [[1, 3000]]);
  assert.deepEqual(m.stss, [1]);
  assert.deepEqual(m.stsc, [[1, 1, 1]]);
  assert.equal(m.offsets.length, 1);
  assert.deepEqual(m.bytes.slice(m.offsets[0], m.offsets[0] + m.sizes[0]), s[0].data);
  assert.equal(m.mdhd.duration, 3000);
});

test("stco switches to co64 by itself when offsets pass the limit, and offsets account for the bigger moov", () => {
  const s = samples(40, 10);
  const small = parse(muxMp4({ ...BASE, samples: s, samplesPerChunk: 4 }));
  assert.equal(small.co64, false);
  const total = small.bytes.length;
  // A limit just below the file end: the 32-bit layout would overflow it.
  const m = parse(muxMp4({ ...BASE, samples: s, samplesPerChunk: 4, limit: total - 1 }));
  assert.equal(m.co64, true);
  assert.ok(find(m.top, "moov").size > find(small.top, "moov").size, "moov was re-measured");
  const per = chunkSizes(m.stsc, m.offsets.length);
  let i = 0;
  for (let c = 0; c < m.offsets.length; c++) {
    let o = m.offsets[c];
    for (let k = 0; k < per[c]; k++, i++) {
      assert.deepEqual(m.bytes.slice(o, o + m.sizes[i]), s[i].data);
      o += m.sizes[i];
    }
  }
  // A limit the 32-bit layout fits under keeps stco.
  assert.equal(parse(muxMp4({ ...BASE, samples: s, samplesPerChunk: 4, limit: total })).co64, false);
});

// ---------- frame reordering (B-frames) ----------


/**
 * Decode-order presentation indexes like an I P B B encoder with a keyframe
 * every `gop` frames: 0, 3, 1, 2, 6, 4, 5, ... (each GOP is closed).
 */
function ipbbOrder(n, gop) {
  const order = [];
  for (let g = 0; g < n; g += gop) {
    const end = Math.min(n, g + gop);
    order.push(g);
    let k = g + 1;
    while (k < end) {
      const p = Math.min(k + 2, end - 1);
      order.push(p);
      for (let b = k; b < p; b++) order.push(b);
      k = p + 1;
    }
  }
  return order;
}

function reordered(n, gop, d = 3000) {
  return ipbbOrder(n, gop).map((p, i) => ({ data: sample(i, p % gop === 0), duration: d, key: p % gop === 0, pts: p * d }));
}

test("ipbbOrder helper gives a permutation with B-frames", () => {
  assert.deepEqual(ipbbOrder(7, 7), [0, 3, 1, 2, 6, 4, 5]);
  const o = ipbbOrder(100, 30);
  assert.deepEqual([...o].sort((a, b) => a - b), [...Array(100).keys()]);
});

test("reordered samples get ctts and an edit list; composition times match the input pts", () => {
  const d = 3000;
  const s = reordered(65, 30, d);
  const m = parse(muxMp4({ ...BASE, samples: s }));
  assert.deepEqual(m.stblKids, ["stsd", "stts", "ctts", "stss", "stsc", "stsz", "stco"]);
  assert.deepEqual(m.trakKids, ["tkhd", "edts", "mdia"]);
  assert.equal(m.cttsVersion, 0);
  // Decode times step by one frame; offsets are non-negative after the shift.
  assert.deepEqual(m.stts, [[65, d]]);
  const offsets = expand(m.ctts);
  assert.equal(offsets.length, 65);
  assert.ok(offsets.every((x) => x >= 0));
  assert.equal(m.elst.entries.length, 1);
  const { mediaTime, duration, rate, frac } = m.elst.entries[0];
  assert.deepEqual([rate, frac], [1, 0]);
  // Presentation time = decode time + offset - edit shift, equals the input pts.
  const pts = offsets.map((off, i) => i * d + off - mediaTime);
  assert.deepEqual(
    pts,
    s.map((x) => x.pts),
  );
  // The first presented frame starts at 0 and frames are contiguous.
  assert.deepEqual([...pts].sort((a, b) => a - b), [...Array(65).keys()].map((k) => k * d));
  // Decode never comes after presentation.
  offsets.forEach((off, i) => assert.ok(i * d <= i * d + off));
  // Durations: presented length everywhere.
  assert.equal(m.mdhd.duration, 65 * d);
  assert.equal(duration, Math.round(((65 * d) / 90000) * 1000));
  assert.equal(m.mvhd.duration, duration);
  assert.equal(m.tkhd.duration, duration);
  // Keyframes are the I-frames, in decode order.
  assert.deepEqual(m.stss, [1, 31, 61]);
});

test("shift equals the largest decode-ahead of any frame", () => {
  const s = reordered(7, 7);
  const m = parse(muxMp4({ ...BASE, samples: s }));
  // decode order pts 0,3,1,2,6,4,5: dts 0..6, pts - dts = 0,2,-1,-1,2,-1,-1 -> shift 1 frame
  assert.equal(m.elst.entries[0].mediaTime, 3000);
  assert.deepEqual(expand(m.ctts), [1, 3, 0, 0, 3, 0, 0].map((x) => x * 3000));
});

test("in-order pts gives no ctts and no edit list", () => {
  const s = samples(10, 5).map((x, i) => ({ ...x, pts: i * 3000 }));
  const m = parse(muxMp4({ ...BASE, samples: s }));
  assert.equal(m.ctts, null);
  assert.equal(m.elst, null);
});

test("reordered output keeps offsets right with co64 and the automatic switch", () => {
  const s = reordered(40, 20);
  const small = parse(muxMp4({ ...BASE, samples: s, samplesPerChunk: 4 }));
  const m = parse(muxMp4({ ...BASE, samples: s, samplesPerChunk: 4, limit: small.bytes.length - 1 }));
  assert.equal(m.co64, true);
  const per = chunkSizes(m.stsc, m.offsets.length);
  let i = 0;
  for (let c = 0; c < m.offsets.length; c++) {
    let o = m.offsets[c];
    for (let k = 0; k < per[c]; k++, i++) {
      assert.deepEqual(m.bytes.slice(o, o + m.sizes[i]), s[i].data);
      o += m.sizes[i];
    }
  }
  assert.ok(m.offsets[0] > find(m.top, "moov").end);
});

test("bad pts are rejected", () => {
  const mixed = samples(3, 1);
  mixed[0].pts = 0;
  assert.throws(() => muxMp4({ ...BASE, samples: mixed }), /pts/);
  const dup = samples(3, 1).map((x) => ({ ...x, pts: 0 }));
  assert.throws(() => muxMp4({ ...BASE, samples: dup }), /pts/);
  const neg = samples(3, 1).map((x, i) => ({ ...x, pts: i * 3000 - 1 }));
  assert.throws(() => muxMp4({ ...BASE, samples: neg }), /pts/);
});
