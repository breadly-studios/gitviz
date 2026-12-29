import { test } from "node:test";
import assert from "node:assert/strict";
import { splitAnnexB, splitAvcc, detectFormat, toAvcc, avcCFromNals, nalType, rbsp } from "../js/avc.js";

// Real-looking parameter sets. SPS: High profile (100), level 3.1, 4:2:0, 8 bit.
// Bits after profile/constraints/level: sps_id ue(0)=1, chroma ue(1)=010,
// bit_depth_luma ue(0)=1, bit_depth_chroma ue(0)=1, then filler.
const SPS_HIGH = Uint8Array.from([0x67, 0x64, 0x00, 0x1f, 0b10101100, 0xd9, 0x40, 0x50]);
const SPS_MAIN = Uint8Array.from([0x67, 0x4d, 0x40, 0x1f, 0xe8, 0x80]);
const PPS = Uint8Array.from([0x68, 0xeb, 0xe3, 0xcb]);
const IDR = Uint8Array.from([0x65, 0x88, 0x84, 0x00, 0x33]);
const SLICE = Uint8Array.from([0x41, 0x9a, 0x02]);
const AUD = Uint8Array.from([0x09, 0xf0]);

const annexB = (nals, long = true) => Uint8Array.from(nals.flatMap((n, i) => [...(long || i === 0 ? [0, 0, 0, 1] : [0, 0, 1]), ...n]));
const avcc = (nals) =>
  Uint8Array.from(
    nals.flatMap((n) => [(n.length >>> 24) & 255, (n.length >>> 16) & 255, (n.length >>> 8) & 255, n.length & 255, ...n]),
  );

test("splitAnnexB handles 3- and 4-byte start codes and trailing zeros", () => {
  const b = annexB([AUD, SPS_HIGH, PPS, IDR], false);
  const withTrailing = Uint8Array.from([...b.slice(0, 6), 0, 0, ...b.slice(6)]); // AUD followed by trailing_zero_8bits
  for (const input of [b, withTrailing, annexB([AUD, SPS_HIGH, PPS, IDR])]) {
    const nals = splitAnnexB(input);
    assert.deepEqual(
      nals.map((n) => [...n]),
      [AUD, SPS_HIGH, PPS, IDR].map((n) => [...n]),
    );
  }
});

test("splitAvcc parses exact length-prefixed data and rejects the rest", () => {
  assert.deepEqual(
    splitAvcc(avcc([IDR, SLICE])).map((n) => [...n]),
    [[...IDR], [...SLICE]],
  );
  assert.equal(splitAvcc(Uint8Array.from([0, 0, 0, 9, 0x65])), null, "length past the end");
  assert.equal(splitAvcc(annexB([SPS_HIGH, PPS, IDR])), null, "start codes are not lengths");
  assert.equal(splitAvcc(new Uint8Array(0)), null);
});

test("detectFormat tells AVCC and Annex B apart", () => {
  assert.equal(detectFormat(avcc([IDR])), "avc");
  assert.equal(detectFormat(annexB([SPS_HIGH, PPS, IDR])), "annexb");
  assert.equal(detectFormat(annexB([SPS_HIGH, PPS, IDR], false)), "annexb");
  // A 300-byte NAL in AVCC starts with 00 00 01 2c, like a 3-byte start code; it parses exactly as AVCC.
  const big = new Uint8Array(300).fill(7);
  big[0] = 0x41;
  assert.equal(detectFormat(avcc([big])), "avc");
  assert.equal(detectFormat(Uint8Array.from([1, 2, 3])), null);
});

test("toAvcc converts Annex B to length-prefixed NAL units and leaves AVCC alone", () => {
  const nals = [SPS_HIGH, PPS, IDR];
  assert.deepEqual([...toAvcc(annexB(nals), "annexb")], [...avcc(nals)]);
  const a = avcc([SLICE]);
  assert.equal(toAvcc(a, "avc"), a);
});

test("avcCFromNals builds a High-profile record with the chroma/bit-depth extension", () => {
  const c = avcCFromNals([AUD, SPS_HIGH, PPS, IDR]);
  assert.deepEqual(
    [...c],
    [
      1, 0x64, 0x00, 0x1f, 0xff, 0xe1, 0, SPS_HIGH.length, ...SPS_HIGH, 1, 0, PPS.length, ...PPS,
      0xfc | 1, 0xf8 | 0, 0xf8 | 0, 0,
    ],
  );
});

test("avcCFromNals builds a Main-profile record without extension", () => {
  const c = avcCFromNals([SPS_MAIN, PPS, IDR]);
  assert.deepEqual([...c], [1, 0x4d, 0x40, 0x1f, 0xff, 0xe1, 0, SPS_MAIN.length, ...SPS_MAIN, 1, 0, PPS.length, ...PPS]);
});

test("avcCFromNals returns null without SPS or PPS", () => {
  assert.equal(avcCFromNals([PPS, IDR]), null);
  assert.equal(avcCFromNals([SPS_HIGH, IDR]), null);
});

test("nalType reads the low 5 bits", () => {
  assert.equal(nalType(IDR), 5);
  assert.equal(nalType(SPS_HIGH), 7);
});

test("rbsp drops emulation prevention bytes and the NAL header", () => {
  assert.deepEqual(rbsp(Uint8Array.from([0x67, 0, 0, 3, 1, 0, 0, 3, 0, 5])), [0, 0, 1, 0, 0, 0, 5]);
  assert.deepEqual(rbsp(Uint8Array.from([0x67, 1, 3, 0, 3])), [1, 3, 0, 3]);
});
