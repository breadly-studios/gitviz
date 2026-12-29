import { test } from "node:test";
import assert from "node:assert/strict";
import { countAtTime, density, formatDate, parseDate, advance } from "../js/timeline.js";

const cs = [10, 20, 20, 30, 100].map((t, i) => ({ t, a: i % 2, msg: "", changes: [] }));

test("countAtTime returns how many commits happened at or before t", () => {
  assert.equal(countAtTime(cs, 0), 0);
  assert.equal(countAtTime(cs, 10), 1);
  assert.equal(countAtTime(cs, 19), 1);
  assert.equal(countAtTime(cs, 20), 3);
  assert.equal(countAtTime(cs, 99), 4);
  assert.equal(countAtTime(cs, 1000), 5);
  assert.equal(countAtTime([], 5), 0);
});

test("density buckets every commit once", () => {
  const d = density(cs, 9);
  assert.equal(d.length, 9);
  assert.equal(d.reduce((a, b) => a + b, 0), 5);
  assert.equal(d[0], 1);
  assert.equal(d[8], 1);
});

test("density honours an author filter", () => {
  const d = density(cs, 4, (c) => c.a === 0);
  assert.equal(d.reduce((a, b) => a + b, 0), 3);
});

test("density with a single timestamp or no commits", () => {
  assert.deepEqual(density([{ t: 5, a: 0, msg: "", changes: [] }], 3), [1, 0, 0]);
  assert.deepEqual(density([], 3), [0, 0, 0]);
});

test("formatDate and parseDate round-trip in UTC", () => {
  assert.equal(formatDate(0), "1970-01-01");
  assert.equal(formatDate(1700000000), "2023-11-14");
  assert.equal(parseDate("2023-11-14"), 1699920000);
  assert.ok(Number.isNaN(parseDate("garbage")));
});

test("advance moves the playhead and clamps", () => {
  assert.equal(advance(0, 0.5, 10, 100), 5);
  assert.equal(advance(98, 1, 10, 100), 100);
  assert.equal(advance(3, 1, 0, 100), 3);
});
