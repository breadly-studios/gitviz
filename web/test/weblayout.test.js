import { test } from "node:test";
import assert from "node:assert/strict";
import { HUB, assignSpokes, branchSpans, dateRings, layoutWeb, linearGraph } from "../js/weblayout.js";

const T0 = Date.UTC(2020, 0, 1) / 1000;
const DAY = 86400;
const c = (b, p, t = 0) => ({ t: T0 + t * DAY, a: 0, b, p, msg: "" });

// main: 0 1 . . 4 5   branch 1: 2 3 (merged by 4)   branch 2: 6 (live, from 5)
const GRAPH = {
  branches: [{ name: "main", live: true }, { name: "x", live: false }, { name: "y", live: true }],
  commits: [c(0, []), c(0, [0]), c(1, [1]), c(1, [2]), c(0, [1, 3]), c(0, [4]), c(2, [5])],
};

test("a branch spans from its fork to its merge", () => {
  const s = branchSpans(GRAPH);
  assert.deepEqual([s[1].start, s[1].first, s[1].last, s[1].end, s[1].from], [1, 2, 3, 4, 0]);
  assert.equal(s[0].from, -1);
  assert.equal(s[0].count, 4);
});

test("branches that exist at the same time get different spokes, and main keeps spoke 0", () => {
  const spans = [
    { start: 0, end: 100, count: 9, from: -1 },
    ...Array.from({ length: 40 }, (_, i) => ({ start: i * 2, end: i * 2 + 9, count: 1, from: 0 })),
  ];
  const { spokes, spoke } = assignSpokes(spans);
  assert.equal(spoke[0], 0);
  for (let i = 1; i < spans.length; i++) {
    assert.ok(spoke[i] > 0 && spoke[i] < spokes);
    for (let j = 1; j < i; j++) if (spans[j].end >= spans[i].start) assert.notEqual(spoke[i], spoke[j], `${i} and ${j}`);
  }
});

test("a single branch uses one spoke", () => {
  assert.equal(assignSpokes([{ start: 0, end: 5, count: 6, from: -1 }]).spokes, 1);
});

test("time runs outwards, and threads join the commits they link", () => {
  const web = layoutWeb(GRAPH);
  assert.equal(web.r[0], HUB);
  for (let i = 1; i < web.n; i++) assert.ok(web.r[i] > web.r[i - 1]);
  assert.deepEqual(web.links.map((l) => l.kind), ["spoke", "fork", "spoke", "spoke", "merge", "spoke", "fork"]);
  assert.equal(web.links[4].branch, 1, "a merge thread belongs to the merged branch");
  const near = (a, b) => assert.ok(Math.abs(a - b) < 0.01, `${a} vs ${b}`);
  for (const l of web.links) {
    near(web.pts[l.start * 2], web.x[l.from]);
    near(web.pts[l.start * 2 + 1], web.y[l.from]);
    near(web.pts[(l.start + l.count - 1) * 2], web.x[l.to]);
    near(web.pts[(l.start + l.count - 1) * 2 + 1], web.y[l.to]);
  }
});

test("empty and one-commit graphs lay out without NaN", () => {
  assert.equal(layoutWeb({ branches: [], commits: [] }).n, 0);
  const one = layoutWeb({ branches: GRAPH.branches.slice(0, 1), commits: [c(0, [])] });
  assert.ok(Number.isFinite(one.x[0]) && Number.isFinite(one.y[0]));
});

test("a long history without branches winds into a spiral", () => {
  const web = layoutWeb(linearGraph(Array.from({ length: 900 }, (_, i) => ({ t: i, a: 0, msg: "", changes: [] }))));
  assert.equal(web.spokes, 1);
  assert.ok(web.turns > 1);
});

test("date rings use a calendar step that fits the length of the history", () => {
  const rings = (days, n = 400) => {
    const commits = Array.from({ length: n }, (_, i) => c(0, i ? [i - 1] : [], (days * i) / (n - 1)));
    return dateRings(commits, layoutWeb({ branches: GRAPH.branches, commits })).map((r) => r.label);
  };
  assert.deepEqual(rings(0.5), []);
  assert.deepEqual(rings(3), ["2020-01-02", "2020-01-03", "2020-01-04"]);
  assert.deepEqual(rings(150), ["Feb 2020", "Mar 2020", "Apr 2020", "May 2020"]);
  assert.deepEqual(rings(3 * 365).slice(0, 2), ["Jul 2020", "Jan 2021"]);
  assert.deepEqual(rings(6 * 365 + 200), ["2021", "2022", "2023", "2024", "2025", "2026"]);
  assert.ok(rings(60 * 365).length <= 9);
});

test("after a long pause the ring is named after the period work goes on in", () => {
  const commits = [0, 100, 200, 5 * 365, 5 * 365 + 50, 12 * 365 + 20].map((d, i) => c(0, i ? [i - 1] : [], d));
  const labels = dateRings(commits, layoutWeb({ branches: GRAPH.branches, commits })).map((r) => r.label);
  assert.deepEqual(labels.slice(2), ["2024-12-30", "2025-02-18", "2032-01-18"]);
});
