import { test } from "node:test";
import assert from "node:assert/strict";
import { applyCommit, buildHistory, MAX_SNAPSHOT_FILES, stateAt } from "../js/model.js";

function commits() {
  return [
    { t: 1, a: 0, msg: "c0", changes: [["A", "a.txt"], ["A", "src/x.js"]] },
    { t: 2, a: 1, msg: "c1", changes: [["M", "src/x.js"], ["A", "src/lib/y.js"]] },
    { t: 3, a: 0, msg: "c2", changes: [["D", "a.txt"]] },
    { t: 4, a: 2, msg: "c3", changes: [["D", "src/x.js"], ["D", "src/lib/y.js"], ["A", "b.txt"]] },
    { t: 5, a: 1, msg: "c4", changes: [["A", "src/z.js"]] },
  ];
}

const plain = (m) => Object.fromEntries([...m].sort(([a], [b]) => (a < b ? -1 : 1)));

test("applyCommit handles A, M, D and records author and index", () => {
  const files = new Map();
  applyCommit(files, commits()[0], 0);
  applyCommit(files, commits()[1], 1);
  assert.deepEqual(plain(files), {
    "a.txt": { a: 0, i: 0 },
    "src/lib/y.js": { a: 1, i: 1 },
    "src/x.js": { a: 1, i: 1 },
  });
  applyCommit(files, commits()[2], 2);
  assert.equal(files.has("a.txt"), false);
});

test("applyCommit tolerates inconsistent input", () => {
  const files = new Map();
  applyCommit(files, { t: 0, a: 3, msg: "", changes: [["M", "new"], ["D", "ghost"], ["A", "new"]] }, 0);
  assert.deepEqual(plain(files), { new: { a: 3, i: 0 } });
});

test("applyCommit replaces entries instead of mutating them", () => {
  const files = new Map();
  applyCommit(files, commits()[0], 0);
  const before = files.get("src/x.js");
  applyCommit(files, commits()[1], 1);
  assert.deepEqual(before, { a: 0, i: 0 });
});

test("stateAt matches straight replay for every index and interval", () => {
  const cs = commits();
  for (const interval of [1, 2, 3, 100]) {
    const h = buildHistory(cs, { interval });
    const replay = new Map();
    assert.deepEqual(plain(stateAt(h, 0)), {});
    for (let n = 1; n <= cs.length; n++) {
      applyCommit(replay, cs[n - 1], n - 1);
      assert.deepEqual(plain(stateAt(h, n)), plain(replay), `interval ${interval} n ${n}`);
    }
  }
});

test("stateAt clamps the index", () => {
  const h = buildHistory(commits(), { interval: 2 });
  assert.deepEqual(plain(stateAt(h, -5)), {});
  assert.deepEqual(plain(stateAt(h, 99)), plain(stateAt(h, 5)));
});

test("seeking backwards and forwards is repeatable", () => {
  const h = buildHistory(commits(), { interval: 2 });
  const a = plain(stateAt(h, 4));
  stateAt(h, 1);
  const mutated = stateAt(h, 4);
  mutated.clear();
  assert.deepEqual(plain(stateAt(h, 4)), a, "snapshots must not be shared with callers");
});

test("default interval keeps snapshot count bounded", () => {
  const big = Array.from({ length: 10000 }, (_, i) => ({ t: i, a: 0, msg: "", changes: [["M", `f${i % 50}`]] }));
  const h = buildHistory(big);
  assert.ok(h.snapshots.length <= 66, `got ${h.snapshots.length}`);
  assert.equal(stateAt(h, 10000).size, 50);
});

test("a history that begins with very many files keeps fewer snapshots, and seeks right", () => {
  const files = Array.from({ length: 100_000 }, (_, i) => ["A", `old/${i}`]);
  const commits = Array.from({ length: 6400 }, (_, i) => ({ t: i, a: 0, msg: "", changes: i ? [["A", `new/${i}`]] : files }));
  const h = buildHistory(commits);
  assert.ok(h.snapshots.reduce((sum, s) => sum + s.size, 0) <= MAX_SNAPSHOT_FILES);
  assert.ok(h.snapshots.length > 4);
  for (const n of [0, 1, 99, 1600, 3201, 6400]) assert.equal(stateAt(h, n).size, n ? 99_999 + n : 0);
});
