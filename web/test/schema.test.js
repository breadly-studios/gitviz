import { test } from "node:test";
import assert from "node:assert/strict";
import { validate, parseData } from "../js/schema.js";

function good() {
  return {
    version: 1,
    repo: "demo",
    generated: "2024-01-01T00:00:00Z",
    authors: [{ id: 0, name: "Jane" }, { id: 1, name: "Joe" }],
    commits: [
      { t: 100, a: 0, msg: "init", changes: [["A", "README.md"], ["A", "src/a.py"]] },
      { t: 100, a: 1, msg: "edit", changes: [["M", "src/a.py"]] },
      { t: 200, a: 0, msg: "rm", changes: [["D", "README.md"]] },
    ],
  };
}

test("accepts a valid document", () => {
  const r = validate(good());
  assert.deepEqual(r.errors, []);
  assert.equal(r.ok, true);
});

test("accepts empty commits and authors", () => {
  const d = good();
  d.commits = [];
  d.authors = [];
  assert.equal(validate(d).ok, true);
});

test("rejects non-objects", () => {
  for (const v of [null, 1, "x", [], undefined]) {
    const r = validate(v);
    assert.equal(r.ok, false);
    assert.match(r.errors[0], /object/);
  }
});

test("rejects wrong version", () => {
  const d = good();
  d.version = 2;
  const r = validate(d);
  assert.equal(r.ok, false);
  assert.match(r.errors.join("\n"), /version/);
});

test("rejects missing top-level fields", () => {
  for (const k of ["repo", "generated", "authors", "commits"]) {
    const d = good();
    delete d[k];
    const r = validate(d);
    assert.equal(r.ok, false, k);
    assert.match(r.errors.join("\n"), new RegExp(k));
  }
});

test("rejects duplicate and malformed authors", () => {
  const d = good();
  d.authors.push({ id: 1, name: "Dup" });
  d.authors.push({ id: -1, name: "Neg" });
  d.authors.push({ id: 5, name: 7 });
  const msg = validate(d).errors.join("\n");
  assert.match(msg, /authors\[2\].*duplicate/);
  assert.match(msg, /authors\[3\]\.id/);
  assert.match(msg, /authors\[4\]\.name/);
});

test("rejects unknown author reference", () => {
  const d = good();
  d.commits[1].a = 9;
  assert.match(validate(d).errors.join("\n"), /commits\[1\]\.a.*unknown author/);
});

test("rejects unsorted commits", () => {
  const d = good();
  d.commits[2].t = 50;
  assert.match(validate(d).errors.join("\n"), /commits\[2\]\.t.*ascending/);
});

test("rejects bad timestamps and messages", () => {
  const d = good();
  d.commits[0].t = "100";
  d.commits[1].msg = null;
  const msg = validate(d).errors.join("\n");
  assert.match(msg, /commits\[0\]\.t/);
  assert.match(msg, /commits\[1\]\.msg/);
});

test("rejects bad changes", () => {
  const d = good();
  d.commits[0].changes = [
    ["X", "a"],
    ["A"],
    ["A", ""],
    ["A", "/abs"],
    ["A", "a//b"],
    ["A", "dir/"],
    "A a",
  ];
  const msg = validate(d).errors.join("\n");
  for (let i = 0; i < 7; i++) {
    assert.match(msg, new RegExp(`commits\\[0\\]\\.changes\\[${i}\\]`), `change ${i}`);
  }
});

test("caps the number of reported errors", () => {
  const d = good();
  d.commits = Array.from({ length: 500 }, () => ({ t: "x", a: 0, msg: "", changes: [] }));
  const r = validate(d);
  assert.equal(r.ok, false);
  assert.ok(r.errors.length <= 21);
  assert.match(r.errors.at(-1), /more/);
});

test("parseData reports JSON syntax errors", () => {
  assert.throws(() => parseData("{nope"), /not valid JSON/);
});

test("parseData throws with all validation errors", () => {
  assert.throws(() => parseData(JSON.stringify({ version: 1 })), (e) => {
    assert.ok(Array.isArray(e.errors));
    assert.ok(e.errors.length >= 4);
    return true;
  });
});

test("parseData returns the data when valid", () => {
  const d = parseData(JSON.stringify(good()));
  assert.equal(d.repo, "demo");
});

test("rejects timestamps outside the JavaScript date range", () => {
  for (const t of [1e15, -1e15, 8.64e12 + 1]) {
    const d = good();
    d.commits = [{ t, a: 0, msg: "x", changes: [] }];
    const r = validate(d);
    assert.equal(r.ok, false, String(t));
    assert.match(r.errors.join("\n"), /commits\[0\]\.t.*range/);
  }
});

test("accepts timestamps at the edge of the range", () => {
  const d = good();
  d.commits = [
    { t: -8.64e12, a: 0, msg: "x", changes: [] },
    { t: 8.64e12, a: 0, msg: "y", changes: [] },
  ];
  assert.deepEqual(validate(d).errors, []);
});

test("the optional graph is checked", () => {
  const doc = (graph) => ({ version: 1, repo: "r", generated: "", authors: [{ id: 0, name: "a" }], commits: [], graph });
  const commit = (over = {}) => ({ t: 1, a: 0, b: 0, p: [], msg: "", ...over });
  const graph = (...commits) => ({ branches: [{ name: "main", live: true }], commits });
  assert.deepEqual(validate(doc(graph(commit(), commit({ p: [0], n: 3 })))).errors, []);
  for (const [bad, message] of [
    [null, /graph must have/],
    [{ branches: [{ name: 1, live: true }], commits: [] }, /branches\[0\]/],
    [graph(commit({ p: [0] })), /earlier commits/],
    [graph(commit({ b: 1 })), /unknown branch/],
    [graph(commit({ a: 9 })), /unknown author/],
    [graph(commit({ t: 5 }), commit({ t: 4 })), /ascending/],
    [graph(commit({ t: "x" })), /\.t must be/],
    [graph(commit({ n: -1 })), /\.n must be/],
    [graph(commit({ msg: 1 })), /\.msg must be/],
  ]) assert.match(validate(doc(bad)).errors.join(), message);
});
