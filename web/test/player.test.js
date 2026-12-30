import { test } from "node:test";
import assert from "node:assert/strict";
import { buildHistory, stateAt } from "../js/model.js";
import { step } from "../js/galaxy.js";
import { createView, goTo } from "../js/player.js";

function commits() {
  return [
    { t: 1, a: 0, msg: "c0", changes: [["A", "a.txt"], ["A", "src/x.js"]] },
    { t: 2, a: 1, msg: "c1", changes: [["M", "src/x.js"], ["A", "src/lib/y.js"]] },
    { t: 3, a: 0, msg: "c2", changes: [["D", "a.txt"]] },
    { t: 4, a: 2, msg: "c3", changes: [["M", "src/x.js"], ["A", "b.txt"]] },
    { t: 5, a: 1, msg: "c4", changes: [["A", "src/z.js"]] },
  ];
}

const keys = (m) => [...m.keys()].sort();
const ON = { hidden: new Set(), effects: true };

test("createView starts at any commit, snapped and without effects", () => {
  const h = buildHistory(commits(), { interval: 2 });
  const v = createView(h, 3);
  assert.equal(v.applied, 3);
  assert.deepEqual(keys(v.files), keys(stateAt(h, 3)));
  assert.ok(v.scene.files.has("src/lib/y.js"));
  assert.equal(v.scene.beams.length, 0);
  for (const n of v.scene.files.values()) assert.equal(n.alpha, 1);
  assert.equal(createView(h, 99).applied, 5);
});

test("goTo forward applies commits and adds beams and flashes", () => {
  const h = buildHistory(commits());
  const v = createView(h, 0);
  assert.equal(goTo(v, h, 2, ON), true);
  assert.equal(v.applied, 2);
  assert.deepEqual(keys(v.files), ["a.txt", "src/lib/y.js", "src/x.js"]);
  assert.ok(v.scene.files.has("src/lib/y.js"));
  assert.equal(v.scene.beams.length, 4);
  assert.equal(v.scene.files.get("src/x.js").op, "M");
  assert.ok(v.scene.authors.has(0) && v.scene.authors.has(1));
  assert.equal(goTo(v, h, 2.9, ON), false, "fractional positions round down");
});

test("goTo skips hidden authors' effects and honours effects=false", () => {
  const h = buildHistory(commits());
  const v = createView(h, 0);
  goTo(v, h, 2, { hidden: new Set([1]), effects: true });
  assert.equal(v.scene.authors.has(1), false);
  assert.ok(v.scene.beams.every((b) => b.author !== 1));
  const w = createView(h, 0);
  goTo(w, h, 2, { hidden: new Set(), effects: false });
  assert.equal(w.scene.beams.length, 0);
  assert.ok(w.scene.authors.has(0), "avatars still move without effects");
});

test("goTo backward rebuilds the tree from snapshots", () => {
  const h = buildHistory(commits(), { interval: 2 });
  const v = createView(h, 5);
  goTo(v, h, 1, ON);
  assert.equal(v.applied, 1);
  assert.deepEqual(keys(v.files), ["a.txt", "src/x.js"]);
  assert.equal(v.scene.files.has("src/z.js"), false, "a jump back ends at rest");
});

test("stepping two views with the same dt sequence gives identical scenes", () => {
  const h = buildHistory(commits());
  const run = () => {
    const v = createView(h, 0);
    for (let i = 0; i <= 90; i++) {
      goTo(v, h, i / 18, ON);
      step(v.scene, 1 / 30);
    }
    return JSON.stringify({ files: [...v.scene.files.values()].map((f) => [f.path, f.x, f.y, f.alpha]), dirs: [...v.scene.dirs.values()].map((d) => [d.path, d.x, d.y, d.r]), authors: [...v.scene.authors.values()].map((a) => [a.id, a.x, a.y]), beams: v.scene.beams, time: v.scene.time });
  };
  assert.equal(run(), run());
});

test("a jump back takes the authors away who come later", () => {
  const h = buildHistory(commits());
  const v = createView(h, 0);
  goTo(v, h, 5, ON);
  assert.ok(v.scene.authors.has(2));
  goTo(v, h, 1, ON);
  assert.equal(v.scene.authors.size, 0);
});

test("a shortened history shows its first author at the files of that change only", () => {
  const older = Array.from({ length: 200 }, (_, i) => ["A", `old/${i}.txt`]);
  const list = commits();
  list[0] = { ...list[0], n: 1, changes: [...older, ["A", "src/mine.js"]] };
  const h = buildHistory(list);
  const v = createView(h, 0);
  goTo(v, h, 1, ON);
  assert.equal(v.files.size, 201);
  assert.equal(v.scene.beams.length, 1);
  assert.equal(v.scene.files.get("src/mine.js").op, "A");
});
