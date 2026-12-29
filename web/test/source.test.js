import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveDataUrl } from "../js/source.js";

const page = "https://viz.example.test/gitviz/index.html";

test("defaults to sample.json next to the page", () => {
  assert.equal(resolveDataUrl("", page), "https://viz.example.test/gitviz/sample.json");
});

test("accepts relative and same-origin URLs", () => {
  assert.equal(resolveDataUrl("?data=data/repo.json", page), "https://viz.example.test/gitviz/data/repo.json");
  assert.equal(resolveDataUrl("?data=%2Fdata%2Fx.json", page), "https://viz.example.test/data/x.json");
  assert.equal(
    resolveDataUrl("?data=https://viz.example.test/a.json", page),
    "https://viz.example.test/a.json",
  );
});

test("rejects other origins and schemes", () => {
  for (const bad of ["https://evil.example/x.json", "//evil.example/x.json", "javascript:alert(1)", "data:,{}"]) {
    assert.throws(() => resolveDataUrl(`?data=${encodeURIComponent(bad)}`, page), /same origin/, bad);
  }
});

test("rejects an empty data parameter", () => {
  assert.throws(() => resolveDataUrl("?data=", page), /empty/);
});
