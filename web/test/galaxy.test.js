import { test } from "node:test";
import assert from "node:assert/strict";
import { createScene, dropAuthor, fitGalaxy, setFiles, settle, starAt, step, touch } from "../js/galaxy.js";
import { createPainter, drawGalaxy } from "../js/galaxyrender.js";
import { worldToScreen } from "../js/camera.js";

const set = (...paths) => new Set(paths);
const run = (scene, seconds, dt = 1 / 60) => {
  for (let t = 0; t < seconds; t += dt) step(scene, dt);
};
const many = (n, dirs) => new Set(Array.from({ length: n }, (_, i) => `d${i % dirs}/s${i % 7}/f${i}.js`));

/** Folders that cover each other by more than `slack`. */
function overlaps(scene, slack) {
  const list = [...scene.dirs.values()];
  let n = 0;
  list.forEach((a, i) => list.slice(i + 1).forEach((b) => (n += Math.hypot(a.x - b.x, a.y - b.y) < a.r + b.r - slack ? 1 : 0)));
  return n;
}

test("files hang in their folder and folders in their parent", () => {
  const s = createScene();
  assert.equal(setFiles(s, set("a.txt", "src/lib/x.js", "src/lib/y.js")), true);
  assert.equal(setFiles(s, set("a.txt", "src/lib/x.js", "src/lib/y.js")), false);
  assert.deepEqual([...s.dirs.keys()].sort(), ["", "src", "src/lib"]);
  assert.equal(s.files.get("src/lib/x.js").dir, s.dirs.get("src/lib"));
  assert.equal(s.dirs.get("").size, 3);
  assert.equal(s.dirs.get("src/lib").depth, 2);
});

test("a deleted file burns out, the outermost one takes its place and empty folders go", () => {
  const s = createScene();
  setFiles(s, set("a/1", "a/2", "a/3", "b/c/4"));
  settle(s);
  setFiles(s, set("a/2", "a/3"));
  assert.equal(s.files.get("a/1").target, 0);
  assert.equal(s.files.get("a/3").slot, 0);
  assert.equal(s.dirs.get("b").target, 0);
  run(s, 2);
  assert.deepEqual([...s.files.keys()].sort(), ["a/2", "a/3"]);
  assert.deepEqual([...s.dirs.keys()].sort(), ["", "a"]);
  assert.equal(s.dirs.get("").size, 2);
});

test("files and folders that come back while fading are revived", () => {
  const s = createScene();
  setFiles(s, set("a/b/1", "z"));
  settle(s);
  setFiles(s, set("z"));
  step(s, 0.1);
  setFiles(s, set("a/b/1", "z"));
  run(s, 2);
  assert.equal(s.files.get("a/b/1").alpha, 1);
  assert.equal(s.dirs.get("a").live, 1);
  assert.equal(s.dirs.get("").live, 2);
});

test("a name used as a file and as a folder does not collide", () => {
  const s = createScene();
  setFiles(s, set("x"));
  setFiles(s, set("x/y"));
  run(s, 2);
  assert.deepEqual([...s.files.keys()], ["x/y"]);
  assert.ok(s.dirs.has("x"));
});

test("discs make room for each other, settled at once or while playing", () => {
  const s = createScene();
  setFiles(s, many(1200, 12));
  settle(s);
  assert.equal(overlaps(s, 4), 0);
  const p = createScene();
  setFiles(p, many(300, 6));
  run(p, 8);
  assert.equal(overlaps(p, 4), 0);
  for (const d of [...s.dirs.values(), ...p.dirs.values()]) assert.ok(Number.isFinite(d.x + d.y));
});

test("the galaxy keeps floating but stays in place", () => {
  const s = createScene();
  setFiles(s, many(200, 5));
  settle(s);
  const d = s.dirs.get("d0");
  const at = [d.x, d.y];
  const extent = s.extent;
  run(s, 3);
  assert.notDeepEqual([d.x, d.y], at);
  assert.ok(Math.hypot(d.x - at[0], d.y - at[1]) < extent / 2);
  assert.ok(Math.abs(s.extent - extent) < extent * 0.3);
});

test("slow frames do not make it explode", () => {
  const s = createScene();
  setFiles(s, many(400, 8));
  run(s, 10, 0.1);
  assert.ok(s.extent < 3000, `extent ${s.extent}`);
});

test("authors fly to the files they touch, light them up and leave", () => {
  const s = createScene();
  setFiles(s, set("a/1.js", "b/2.js"));
  settle(s);
  touch(s, "a/1.js", 7, "M", true);
  touch(s, "nope", 7, "M", true);
  const f = s.files.get("a/1.js");
  const a = s.authors.get(7);
  const far = Math.hypot(a.x - f.x, a.y - f.y);
  assert.deepEqual([f.flash, f.op, s.beams.length, f.dir.heat], [1, "M", 1, 1]);
  run(s, 1.5);
  assert.ok(Math.hypot(a.x - f.x, a.y - f.y) < far);
  assert.equal(a.alpha, 1);
  run(s, 6);
  assert.deepEqual([s.authors.size, s.beams.length, f.flash], [0, 0, 0]);
});

test("without effects nothing flashes, and hidden authors can be dropped", () => {
  const s = createScene();
  setFiles(s, set("a/1.js"));
  touch(s, "a/1.js", 1, "A", true, false);
  assert.deepEqual([s.files.get("a/1.js").flash, s.beams.length, s.authors.size], [0, 0, 1]);
  settle(s);
  assert.equal(s.authors.get(1).alpha, 1);
  touch(s, "a/1.js", 1, "A", true);
  dropAuthor(s, 1);
  assert.deepEqual([s.authors.size, s.beams.length], [0, 0]);
});

test("the camera shows every folder and leans towards the action", () => {
  const s = createScene();
  setFiles(s, many(600, 9));
  settle(s);
  const cam = fitGalaxy(s, 1200, 700, 230);
  for (const d of s.dirs.values()) {
    const p = worldToScreen(cam, d.x, d.y, 1200, 700);
    assert.ok(p.x > 0 && p.x < 970 && p.y > 0 && p.y < 700, `${d.path} at ${p.x},${p.y}`);
  }
  const hot = s.dirs.get("d3/s3") ?? [...s.dirs.values()].at(-1);
  hot.heat = 1;
  const lean = fitGalaxy(s, 1200, 700, 0);
  hot.heat = 0;
  const calm = fitGalaxy(s, 1200, 700, 0);
  assert.ok(lean.scale > calm.scale);
  assert.ok(Math.hypot(lean.x - hot.x, lean.y - hot.y) < Math.hypot(calm.x - hot.x, calm.y - hot.y));
});

test("starAt finds the star under the pointer", () => {
  const s = createScene();
  setFiles(s, set("a/1.js"));
  settle(s);
  const f = s.files.get("a/1.js");
  assert.equal(starAt(s, f.x + 1, f.y, 2), f);
  assert.equal(starAt(s, f.x + 1e4, f.y, 2), null);
});

test("2,000 folders with 20,000 files move fast enough", () => {
  const s = createScene();
  setFiles(s, new Set(Array.from({ length: 20000 }, (_, i) => `d${i % 40}/e${i % 2000}/f${i}`)));
  settle(s);
  const t0 = performance.now();
  for (let i = 0; i < 10; i++) step(s, 1 / 60);
  const ms = (performance.now() - t0) / 10;
  assert.ok(ms < 60, `${ms} ms per step`);
});

test("the glow is painted once per color and hidden authors are left out", () => {
  const texts = [];
  const canvases = [];
  const fakeCtx = () =>
    new Proxy({}, {
      get: (t, k) => t[k] ?? (k === "measureText" ? (x) => ({ width: x.length * 6 }) : k === "createRadialGradient" ? () => ({ addColorStop() {} }) : k === "fillText" ? (x) => texts.push(x) : () => {}),
      set: (t, k, v) => ((t[k] = v), true),
    });
  const makeCanvas = (width, height) => {
    const ctx = fakeCtx();
    canvases.push({ width, height, getContext: () => ctx });
    return canvases.at(-1);
  };
  const s = createScene();
  setFiles(s, set("src/1.js", "src/2.js"));
  settle(s);
  touch(s, "src/1.js", 1, "M", true);
  touch(s, "src/2.js", 2, "M", true);
  run(s, 0.3);
  const authors = new Map([[1, { name: "Ada", initials: "A", color: "#ff0000" }], [2, { name: "Bob", initials: "B", color: "#00ff00" }]]);
  const v = { w: 800, h: 600, dpr: 1, cam: fitGalaxy(s, 800, 600), scene: s, palette: { bg: "#000", text: "#fff", textDim: "#aaa", panel: "#111" }, authors, hidden: new Set([2]), hover: null, date: "2024-01-01" };
  const painter = createPainter(makeCanvas);
  drawGalaxy(fakeCtx(), v, painter);
  const made = canvases.length;
  drawGalaxy(fakeCtx(), v, painter);
  assert.equal(canvases.length, made, "sprites are kept");
  assert.ok(texts.includes("Ada") && texts.includes("src") && texts.includes("2024-01-01") && texts.includes(".js  2"));
  assert.ok(!texts.includes("Bob"));
});
