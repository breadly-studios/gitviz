// Test helper (no tests here): a small ISO BMFF parser, independent of the
// muxer, shared by mp4.test.js, encode.test.js and others.
import assert from "node:assert/strict";

// ---------- a small ISO BMFF parser, independent of the muxer ----------

const CONTAINERS = new Set(["moov", "trak", "edts", "mdia", "minf", "dinf", "stbl"]);

export function concat(parts) {
  const out = new Uint8Array(parts.reduce((s, p) => s + p.byteLength, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.byteLength;
  }
  return out;
}

export const fourcc = (b, o) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);

/** Parse boxes in [start, end); every box must fit exactly. */
export function parseBoxes(bytes, start, end) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const boxes = [];
  let o = start;
  while (o < end) {
    assert.ok(o + 8 <= end, `box header at ${o} overruns its parent`);
    let size = dv.getUint32(o);
    const type = fourcc(bytes, o + 4);
    let header = 8;
    if (size === 1) {
      size = Number(dv.getBigUint64(o + 8));
      header = 16;
    }
    assert.ok(size >= header, `${type} size ${size} too small`);
    assert.ok(o + size <= end, `${type} at ${o} (size ${size}) overruns its parent ending at ${end}`);
    const box = { type, start: o, size, header, bodyStart: o + header, end: o + size };
    if (CONTAINERS.has(type)) box.children = parseBoxes(bytes, box.bodyStart, box.end);
    boxes.push(box);
    o += size;
  }
  assert.equal(o, end, "boxes must fill their parent exactly");
  return boxes;
}

export function find(boxes, path) {
  let cur = { children: boxes };
  for (const t of path.split("/")) {
    const hits = (cur.children ?? []).filter((b) => b.type === t);
    assert.equal(hits.length, 1, `expected one ${t} in ${path}`);
    cur = hits[0];
  }
  return cur;
}

export function parse(parts) {
  const bytes = concat(parts);
  const dv = new DataView(bytes.buffer);
  const top = parseBoxes(bytes, 0, bytes.length);
  const stbl = "moov/trak/mdia/minf/stbl";
  const body = (path) => find(top, path).bodyStart;
  const u32 = (o) => dv.getUint32(o);

  const table = (path, n, read) => {
    const o = body(path) + 4; // version+flags
    const count = u32(o);
    const rows = [];
    for (let i = 0; i < count; i++) rows.push(read(o + 4 + i * n));
    return rows;
  };
  const stts = table(`${stbl}/stts`, 8, (o) => [u32(o), u32(o + 4)]);
  const has = (path, t) => (find(top, path).children ?? []).some((b) => b.type === t);
  const cttsVersion = has(stbl, "ctts") ? bytes[body(`${stbl}/ctts`)] : null;
  const ctts = has(stbl, "ctts") ? table(`${stbl}/ctts`, 8, (o) => [u32(o), cttsVersion === 1 ? dv.getInt32(o + 4) : u32(o + 4)]) : null;
  let elst = null;
  if (has("moov/trak", "edts")) {
    const e = body("moov/trak/edts/elst");
    const v = bytes[e];
    const n = u32(e + 4);
    elst = { version: v, entries: [] };
    for (let k = 0, o = e + 8; k < n; k++) {
      if (v === 1) {
        elst.entries.push({ duration: Number(dv.getBigUint64(o)), mediaTime: Number(dv.getBigInt64(o + 8)), rate: dv.getInt16(o + 16), frac: dv.getInt16(o + 18) });
        o += 20;
      } else {
        elst.entries.push({ duration: u32(o), mediaTime: dv.getInt32(o + 4), rate: dv.getInt16(o + 8), frac: dv.getInt16(o + 10) });
        o += 12;
      }
    }
  }
  const stsc = table(`${stbl}/stsc`, 12, (o) => [u32(o), u32(o + 4), u32(o + 8)]);
  const stss = find(top, stbl).children.some((b) => b.type === "stss") ? table(`${stbl}/stss`, 4, (o) => u32(o)) : null;
  const stszO = body(`${stbl}/stsz`) + 4;
  const fixed = u32(stszO);
  const count = u32(stszO + 4);
  const sizes = [];
  for (let i = 0; i < count; i++) sizes.push(fixed || u32(stszO + 8 + i * 4));
  const stblKids = find(top, stbl).children.map((b) => b.type);
  const co64 = stblKids.includes("co64");
  const offsets = co64
    ? table(`${stbl}/co64`, 8, (o) => Number(dv.getBigUint64(o)))
    : table(`${stbl}/stco`, 4, (o) => u32(o));

  const mvhd = body("moov/mvhd");
  const mdhd = body("moov/trak/mdia/mdhd");
  const tkhd = body("moov/trak/tkhd");
  const stsd = find(top, `${stbl}/stsd`);
  const entry = stsd.bodyStart + 8; // version/flags + entry_count
  const avc1 = { type: fourcc(bytes, entry + 4), size: u32(entry) };
  const ve = entry + 8; // after avc1 header
  avc1.width = dv.getUint16(ve + 24);
  avc1.height = dv.getUint16(ve + 26);
  const avcCStart = ve + 78;
  const avcC = { type: fourcc(bytes, avcCStart + 4), size: u32(avcCStart) };
  avcC.payload = bytes.slice(avcCStart + 8, avcCStart + avcC.size);

  return {
    bytes,
    top,
    stblKids,
    stts,
    ctts,
    cttsVersion,
    elst,
    trakKids: find(top, "moov/trak").children.map((b) => b.type),
    stsc,
    stss,
    sizes,
    offsets,
    co64,
    avc1,
    avcC,
    stsdEntries: u32(stsd.bodyStart + 4),
    stsdEnd: stsd.end,
    mvhd: { version: bytes[mvhd], timescale: u32(mvhd + 12), duration: u32(mvhd + 16), nextTrack: u32(mvhd + 96) },
    mdhd: { version: bytes[mdhd], timescale: u32(mdhd + 12), duration: u32(mdhd + 16), lang: dv.getUint16(mdhd + 20) },
    tkhd: { flags: u32(tkhd) & 0xffffff, trackId: u32(tkhd + 12), duration: u32(tkhd + 20), width: u32(tkhd + 76) / 65536, height: u32(tkhd + 80) / 65536 },
    hdlr: fourcc(bytes, body("moov/trak/mdia/hdlr") + 8),
  };
}

/** Expand stsc into the number of samples in each chunk. */
export function chunkSizes(stsc, chunkCount) {
  const out = [];
  for (let i = 0; i < stsc.length; i++) {
    const [first, per] = stsc[i];
    const next = i + 1 < stsc.length ? stsc[i + 1][0] : chunkCount + 1;
    for (let c = first; c < next; c++) out.push(per);
  }
  return out;
}

/** Expand a run-length table [[count, value], ...] into one value per sample. */
export const expand = (rows) => rows.flatMap(([n, v]) => Array(n).fill(v));
