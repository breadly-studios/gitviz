import { test } from "node:test";
import assert from "node:assert/strict";
import { layoutWeb, linearGraph } from "../js/weblayout.js";
import { createWebScene, fitWeb, nearestCommit, showCommits, stepWeb } from "../js/webscene.js";
import { activeBranches, drawWeb } from "../js/webrender.js";

const commits = Array.from({ length: 500 }, (_, i) => ({ t: i * 9000, a: i % 30, msg: `c${i}`, changes: [] }));
const graph = linearGraph(commits);
const web = layoutWeb(graph);
const on = { hidden: new Set(), effects: true };

test("new commits glow and bring their author; both fade", () => {
  const s = createWebScene();
  assert.equal(showCommits(s, web, graph.commits, 3, on), true);
  assert.equal(showCommits(s, web, graph.commits, 3.9, on), false, "a part of a commit changes nothing");
  assert.deepEqual([...s.births.keys()], [0, 1, 2]);
  assert.equal(s.avatars.size, 3);
  for (let i = 0; i < 10; i++) stepWeb(s, web, 0.1);
  assert.equal(s.births.size, 0);
  assert.equal(s.avatars.get(0).alpha, 1);
  for (let i = 0; i < 40; i++) stepWeb(s, web, 0.1);
  assert.equal(s.avatars.size, 0);
});

test("going back removes later authors, and hidden authors never appear", () => {
  const s = createWebScene();
  showCommits(s, web, graph.commits, 5, { hidden: new Set([1]), effects: true });
  assert.deepEqual([...s.avatars.keys()], [0, 2, 3, 4]);
  showCommits(s, web, graph.commits, 3, on);
  assert.equal(s.shown, 3);
  assert.deepEqual([...s.avatars.keys()], [0, 2]);
  assert.equal(s.births.size, 0);
});

test("a jump shows only a few recent authors", () => {
  const s = createWebScene();
  showCommits(s, web, graph.commits, 500, on);
  assert.equal([...s.avatars.values()].filter((a) => a.last > -Infinity).length, 12);
});

test("reduced motion: no glow, everything in place at once", () => {
  const s = createWebScene();
  showCommits(s, web, graph.commits, 40, { hidden: new Set(), effects: false });
  assert.equal(s.births.size, 0);
  stepWeb(s, web, 0.01, true);
  assert.ok([...s.avatars.values()].every((a) => a.alpha === 1));
});

test("the camera holds the whole web beside a panel on the right", () => {
  const cam = fitWeb(web, 500, 1000, 600, 200);
  const edge = web.r[499] * cam.scale;
  assert.ok(edge < 300);
  assert.equal(Math.round(500 - cam.x * cam.scale), 400, "centred in the free 800 pixels");
  assert.ok(fitWeb(web, 0, 10, 10).scale > 0, "even in a tiny window");
});

test("nearestCommit respects its reach and what is shown", () => {
  assert.equal(nearestCommit(web, 500, web.x[77], web.y[77], 1), 77);
  assert.notEqual(nearestCommit(web, 50, web.x[77], web.y[77], 1), 77);
  assert.equal(nearestCommit(web, 500, 1e6, 0, 5), -1);
});

test("merged branches lose their label, live ones keep it", () => {
  const branches = [{ name: "main", live: true }, { name: "gone", live: false }, { name: "open", live: true }];
  const list = [
    [0, []],
    [1, [0]],
    [2, [0]],
    [0, [0, 1]],
    [0, [3]],
  ].map(([b, p], t) => ({ t, a: 0, b, p, msg: "" }));
  const w = layoutWeb({ branches, commits: list });
  const names = (n) => activeBranches(w, branches, list, n).map((x) => branches[x.branch].name);
  assert.deepEqual(names(3), ["main", "open", "gone"]);
  assert.deepEqual(names(5), ["main", "open"]);
});

test("drawing works at every size of history, with and without a hovered commit", () => {
  const texts = [];
  const target = { measureText: (t) => ({ width: t.length * 7 }), fillText: (t) => texts.push(t) };
  const ctx = new Proxy(target, {
    get: (t, k) => t[k] ?? ((...args) => assert.ok(args.every((a) => typeof a !== "number" || Number.isFinite(a)), `${String(k)}(${args})`)),
    set: () => true,
  });
  const authors = new Map(Array.from({ length: 30 }, (_, i) => [i, { name: `Author ${i}`, initials: "A", color: "#338ced" }]));
  for (const n of [0, 1, 2, 500]) {
    const scene = createWebScene();
    showCommits(scene, web, graph.commits, n, on);
    stepWeb(scene, web, 0.1);
    for (const hover of [-1, n - 1]) {
      drawWeb(ctx, { w: 800, h: 600, dpr: 1, cam: fitWeb(web, n, 800, 600), web, scene, commits: graph.commits, branches: graph.branches, rings: [], palette: {}, authors, hidden: new Set([29]), hover });
    }
  }
  assert.ok(texts.includes("main"));
  assert.ok(!texts.includes("Author 29"), "a hidden author is not named");
});
