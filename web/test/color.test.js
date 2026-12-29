import { test } from "node:test";
import assert from "node:assert/strict";
import { authorHue, authorColor, initials, extension, starColor, hashString, inkOn, rankedColors } from "../js/color.js";

test("authorHue is stable and in range", () => {
  for (let id = 0; id < 1000; id++) {
    const h = authorHue(id);
    assert.equal(h, authorHue(id));
    assert.ok(Number.isInteger(h) && h >= 0 && h < 360, `${id} -> ${h}`);
  }
});

test("first few authors get well separated hues", () => {
  const hues = [0, 1, 2, 3, 4].map(authorHue);
  for (let i = 0; i < hues.length; i++) {
    for (let j = i + 1; j < hues.length; j++) {
      const d = Math.abs(hues[i] - hues[j]);
      assert.ok(Math.min(d, 360 - d) >= 25, `${i} vs ${j}: ${hues[i]} ${hues[j]}`);
    }
  }
});

test("authorColor returns an hsl string per theme", () => {
  assert.match(authorColor(3, true), /^hsl\(\d+ \d+% \d+%\)$/);
  assert.notEqual(authorColor(3, true), authorColor(3, false));
  assert.equal(authorColor(3, false), authorColor(3, false));
});

test("initials", () => {
  assert.equal(initials("Jane Doe"), "JD");
  assert.equal(initials("jane"), "J");
  assert.equal(initials("ada lovelace byron"), "AB");
  assert.equal(initials("first.last"), "FL");
  assert.equal(initials("  "), "?");
  assert.equal(initials(""), "?");
  assert.equal(initials("Ölaf Ümlaut"), "ÖÜ");
  assert.equal(initials("😀 Smile"), "😀S");
});


test("extension", () => {
  assert.equal(extension("a/b/c.PY"), "py");
  assert.equal(extension("a/b.d/Makefile"), "");
  assert.equal(extension(".gitignore"), "");
  assert.equal(extension("x.tar.gz"), "gz");
});

test("hashString and starColor are stable", () => {
  assert.equal(hashString(""), 0x811c9dc5);
  assert.equal(hashString("js"), hashString("js"));
  assert.equal(starColor("js"), starColor("js"));
  assert.notEqual(starColor("js"), starColor("py"));
  assert.match(starColor(""), /^#/);
});

test("the eight busiest authors get their own color, everyone else shares one", () => {
  for (const dark of [true, false]) {
    const ids = Array.from({ length: 12 }, (_, i) => 100 - i);
    const colors = ids.map((id) => rankedColors(ids, dark).get(id));
    assert.equal(new Set(colors.slice(0, 8).map((c) => c.color)).size, 8);
    assert.equal(new Set(colors.slice(8).map((c) => c.color)).size, 1);
    assert.ok(!colors.slice(0, 8).some((c) => c.color === colors[8].color));
  }
});

test("ink is readable on its color", () => {
  assert.equal(inkOn("#ffffff"), "#000000");
  assert.equal(inkOn("#000000"), "#ffffff");
  assert.equal(inkOn("#f2a600"), "#000000");
});
