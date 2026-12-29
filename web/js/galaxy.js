// The galaxy: a repository as a cloud of stars that floats and grows. Pure
// module (no DOM); galaxyrender.js only reads the scene.
//
// - A folder is a body. It hangs on a spring from its parent folder and pushes
//   every other folder away, so the tree unfolds by itself and makes room when
//   something grows.
// - A file is a star. The files of a folder pack into a slowly turning disc
//   around it. New ones fly out of the centre, deleted ones burn out.
// - Authors are drawn to the files they touch, hover next to them for a while
//   and drift off.
//
// All "random" choices come from hashes of paths, so the same steps always give
// the same picture; the MP4 export depends on that.

import { extension, hashString } from "./color.js";

const TAU = Math.PI * 2;
const GOLDEN = Math.PI * (3 - Math.sqrt(5));
const STAR_GAP = 3.6; // world units between neighbouring files
const SPRING = 14; // pull towards the wanted distance from the parent
const PUSH = 5200; // strength of the push between folders
const DRAG = 2.6; // speed lost per second
const MAX_SPEED = 700;
const MAX_STEP = 1 / 30; // longer steps are split, or the springs would overshoot
const THETA = 0.9; // how coarse far groups of folders are treated
const DRIFT = 5; // acceleration of the idle floating
const TURN = 0.012; // the whole galaxy turns, radians per second
const FADE_PER_SEC = 1.8;
const FLASH_PER_SEC = 0.9;
const BEAM_PER_SEC = 1.5;
const HEAT_PER_SEC = 0.55;
const AUTHOR_IDLE_SEC = 3;
const MAX_AUTHORS = 14; // on stage at once; whoever was busy longest ago leaves first
const MAX_BEAMS = 500;

/**
 * @param {Map<string, string>} [colors]  star color per file extension
 * @param {object | null} [names]  what to call the paths, when they are not files (see server.js)
 */
export function createScene(colors = new Map(), names = null) {
  const root = makeDir("", null, 0, 0, 0);
  return { dirs: new Map([["", root]]), files: new Map(), authors: new Map(), beams: [], time: 0, extent: 60, colors, names };
}

function makeDir(path, parent, x, y, alpha = 0) {
  return { path, parent, depth: parent ? parent.depth + 1 : 0, x, y, vx: 0, vy: 0, ax: 0, ay: 0, files: [], live: 0, size: 0, exts: new Map(), ext: "", r: 3, spin: (hashString(path) % 628) / 100, alpha, target: 1, heat: 0, seed: hashString(path) };
}

const parentPath = (p) => p.slice(0, Math.max(0, p.lastIndexOf("/")));
const discRadius = (n) => 3 + STAR_GAP * Math.sqrt(n);

/** Where star number `k` of a disc belongs: a sunflower spiral, filled from the centre. */
function slot(k) {
  const r = STAR_GAP * Math.sqrt(k + 0.7);
  return [r * Math.cos(k * GOLDEN), r * Math.sin(k * GOLDEN)];
}

function openDir(scene, path) {
  let d = scene.dirs.get(path);
  if (d && d.target === 1) return d;
  const parent = openDir(scene, parentPath(path));
  if (!d) {
    // Leave the parent on the side away from its own parent, spread by hash.
    const up = parent.parent;
    const base = up ? Math.atan2(parent.y - up.y, parent.x - up.x) : 0;
    const spread = ((hashString(path) % 1000) / 1000 - 0.5) * (up ? 2.4 : TAU);
    const reach = parent.r + 4;
    d = makeDir(path, parent, parent.x + reach * Math.cos(base + spread), parent.y + reach * Math.sin(base + spread));
    d.vx = parent.vx;
    d.vy = parent.vy;
    scene.dirs.set(path, d);
  }
  d.target = 1;
  parent.live++;
  return d;
}

function leaveDir(d) {
  // An empty folder disappears, and maybe its parents with it. The root stays.
  for (; d.parent && d.live === 0 && d.target === 1; d = d.parent) {
    d.target = 0;
    d.parent.live--;
  }
}

function resize(d, ext, by) {
  d.live += by;
  d.exts.set(ext, (d.exts.get(ext) ?? 0) + by);
  let most = 0;
  for (const [e, n] of d.exts) if (n > most) [d.ext, most] = [e, n];
  for (let up = d; up; up = up.parent) up.size += by;
}

/** Make the stars match `paths` (a Map or Set). Returns true if any came or went. */
export function setFiles(scene, paths) {
  let changed = false;
  for (const f of scene.files.values()) {
    if (f.target === 0 || paths.has(f.path)) continue;
    changed = true;
    f.target = 0;
    const list = f.dir.files;
    const filler = list.pop(); // the outermost star takes the free place
    if (filler !== f) {
      list[f.slot] = filler;
      filler.slot = f.slot;
    }
    resize(f.dir, f.ext, -1);
    leaveDir(f.dir);
  }
  for (const path of paths.keys()) {
    let f = scene.files.get(path);
    if (f && f.target === 1) continue;
    changed = true;
    const dir = openDir(scene, parentPath(path));
    if (!f || f.dir !== dir) {
      f = { path, dir, ext: extension(path), slot: 0, ox: 0, oy: 0, x: dir.x, y: dir.y, alpha: 0, target: 1, flash: 0, op: "A", color: undefined };
      scene.files.set(path, f);
    }
    f.target = 1;
    f.slot = dir.files.push(f) - 1;
    resize(dir, f.ext, 1);
  }
  return changed;
}

/**
 * Record that `author` changed `path` (op "A", "M" or "D"); `lead` calls the
 * author there. With `effects` false (reduced motion) nothing lights up.
 */
export function touch(scene, path, author, op, lead, effects = true) {
  const f = scene.files.get(path);
  if (!f) return;
  if (effects) {
    f.flash = 1;
    f.op = op;
    f.dir.heat = 1;
    scene.beams.push({ author, path, op, life: 1 });
    if (scene.beams.length > MAX_BEAMS) scene.beams.splice(0, scene.beams.length - MAX_BEAMS);
  }
  let a = scene.authors.get(author);
  if (!a) {
    // Fly in from outside the disc.
    const angle = author * GOLDEN + scene.time;
    const far = f.dir.r + 60 + scene.extent * 0.35;
    a = { id: author, dir: f.dir, x: f.dir.x + far * Math.cos(angle), y: f.dir.y + far * Math.sin(angle), vx: 0, vy: 0, alpha: 0, last: scene.time };
    scene.authors.set(author, a);
  }
  a.last = scene.time;
  if (lead) a.dir = f.dir;
}

/** Remove an author and their beams (used when the author is hidden). */
export function dropAuthor(scene, author) {
  scene.authors.delete(author);
  scene.beams = scene.beams.filter((b) => b.author !== author);
}

// ---- physics ----

/** Quadtree over the folders, so that pushing apart costs n log n and not n squared. */
function buildTree(list) {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const d of list) {
    x0 = Math.min(x0, d.x);
    y0 = Math.min(y0, d.y);
    x1 = Math.max(x1, d.x);
    y1 = Math.max(y1, d.y);
  }
  return cell(list, x0, y0, Math.max(x1 - x0, y1 - y0, 1), 0);
}

function cell(list, x, y, size, level) {
  const c = { x: 0, y: 0, q: 0, r: 0, size, list: null, kids: null };
  for (const d of list) {
    const q = charge(d);
    c.q += q;
    c.x += d.x * q;
    c.y += d.y * q;
    c.r = Math.max(c.r, d.r);
  }
  c.x /= c.q;
  c.y /= c.q;
  if (list.length <= 6 || level > 18) {
    c.list = list;
    return c;
  }
  const half = size / 2;
  const parts = [[], [], [], []];
  for (const d of list) parts[(d.x > x + half ? 1 : 0) + (d.y > y + half ? 2 : 0)].push(d);
  c.kids = [];
  parts.forEach((p, i) => {
    if (p.length) c.kids.push(cell(p, x + (i & 1 ? half : 0), y + (i & 2 ? half : 0), half, level + 1));
  });
  return c;
}

const charge = (d) => 4 + d.r;

function pushFrom(d, x, y, q, k) {
  let dx = d.x - x;
  let dy = d.y - y;
  let sq = dx * dx + dy * dy;
  if (sq < 0.01) {
    // On the same spot: part in a direction of its own.
    dx = Math.cos(d.seed) * 0.1;
    dy = Math.sin(d.seed) * 0.1;
    sq = 0.01;
  }
  const f = (k * q) / (sq + 60);
  d.ax += dx * f;
  d.ay += dy * f;
  return Math.sqrt(sq);
}

function repel(d, c, k) {
  if (c.list) {
    for (const o of c.list) {
      if (o === d) continue;
      const dist = pushFrom(d, o.x, o.y, charge(o), k);
      const overlap = d.r + o.r + 6 - dist;
      if (overlap > 0) {
        // Discs must not cover each other; the smaller one gives way.
        const give = (90 * overlap * o.r) / (d.r + o.r) / Math.max(dist, 0.1);
        d.ax += (d.x - o.x) * give;
        d.ay += (d.y - o.y) * give;
      }
    }
    return;
  }
  const dx = d.x - c.x;
  const dy = d.y - c.y;
  const dist = Math.sqrt(dx * dx + dy * dy); // Math.hypot costs a quarter of the whole step
  if (c.size < THETA * dist && dist > d.r + c.r + c.size) pushFrom(d, c.x, c.y, c.q, k);
  else for (const kid of c.kids) repel(d, kid, k);
}

function moveDirs(scene, dt, drift) {
  const list = [...scene.dirs.values()];
  let total = 0;
  for (const d of list) {
    d.r += (discRadius(d.files.length) - d.r) * Math.min(1, 5 * dt);
    d.ax = 0;
    d.ay = 0;
    total += charge(d);
  }
  const tree = buildTree(list);
  const k = PUSH / Math.sqrt(total + 60);
  const t = scene.time;
  for (const d of list) {
    repel(d, tree, k);
    if (drift) {
      d.ax += DRIFT * Math.sin(t * 0.37 + d.seed);
      d.ay += DRIFT * Math.cos(t * 0.31 + d.seed * 1.7);
    }
    const p = d.parent;
    if (!p) continue;
    const dx = d.x - p.x;
    const dy = d.y - p.y;
    const dist = Math.hypot(dx, dy) || 1;
    // Folders with much below them need a longer arm.
    const rest = p.r + d.r + 10 + 5 * Math.sqrt(Math.min(400, d.size - d.files.length));
    const pull = (SPRING * (dist - rest)) / dist;
    d.ax -= dx * pull;
    d.ay -= dy * pull;
    const back = pull / (2 + p.live);
    p.ax += dx * back;
    p.ay += dy * back;
  }
  const keep = Math.exp(-DRAG * dt);
  const turn = drift ? TURN * dt : 0;
  const root = scene.dirs.get("");
  let extent = 0;
  for (const d of list) {
    d.vx = (d.vx + d.ax * dt) * keep;
    d.vy = (d.vy + d.ay * dt) * keep;
    const speed = Math.hypot(d.vx, d.vy);
    if (speed > MAX_SPEED) {
      d.vx *= MAX_SPEED / speed;
      d.vy *= MAX_SPEED / speed;
    }
    d.x += d.vx * dt;
    d.y += d.vy * dt;
  }
  // Keep the first folder in the middle, and turn everything around it.
  const { x: cx, y: cy } = root;
  for (const d of list) {
    const x = d.x - cx;
    const y = d.y - cy;
    d.x = x - y * turn;
    d.y = y + x * turn;
    extent = Math.max(extent, Math.abs(d.x) + d.r, Math.abs(d.y) + d.r);
  }
  for (const a of scene.authors.values()) {
    a.x -= cx;
    a.y -= cy;
  }
  scene.extent = extent;
}

function placeFiles(scene, dt, ease) {
  const k = ease ? 1 - Math.exp(-3.2 * dt) : 1;
  let dir = null;
  let cos = 1;
  let sin = 0;
  for (const f of scene.files.values()) {
    if (f.target === 1) {
      const [x, y] = slot(f.slot);
      f.ox += (x - f.ox) * k;
      f.oy += (y - f.oy) * k;
    }
    if (f.dir !== dir) {
      dir = f.dir;
      cos = Math.cos(dir.spin);
      sin = Math.sin(dir.spin);
    }
    f.x = dir.x + f.ox * cos - f.oy * sin;
    f.y = dir.y + f.ox * sin + f.oy * cos;
  }
}

const isBusy = (scene, a) => scene.time - a.last < AUTHOR_IDLE_SEC;
const standOff = (scene, a) => a.dir.r + 24 + scene.extent * 0.09;

function moveAuthors(scene, dt) {
  const list = [...scene.authors.values()];
  const room = 14 + scene.extent * 0.07; // authors keep this far apart
  for (const a of list) {
    let dx = a.x - a.dir.x;
    let dy = a.y - a.dir.y;
    const dist = Math.hypot(dx, dy) || 1;
    dx /= dist;
    dy /= dist;
    const off = dist - standOff(scene, a);
    // Pulled to a ring around the folder, to the side that faces away from the
    // middle of the galaxy, where the sky is empty.
    const out = Math.hypot(a.dir.x, a.dir.y) || 1;
    const side = (dx * a.dir.y - dy * a.dir.x) / out; // sine of the angle still to go
    let ax = -dx * off * 9 - dy * side * 160;
    let ay = -dy * off * 9 + dx * side * 160;
    for (const o of list) {
      if (o === a) continue;
      const ex = a.x - o.x;
      const ey = a.y - o.y;
      const gap = Math.hypot(ex, ey) || 1;
      if (gap >= room) continue;
      ax += (ex / gap) * (room - gap) * 14;
      ay += (ey / gap) * (room - gap) * 14;
    }
    const keep = Math.exp(-4 * dt);
    a.vx = (a.vx + ax * dt) * keep;
    a.vy = (a.vy + ay * dt) * keep;
    a.x += a.vx * dt;
    a.y += a.vy * dt;
  }
}

const towards = (v, target, by) => (v < target ? Math.min(target, v + by) : Math.max(target, v - by));

function age(scene, dt) {
  for (const f of scene.files.values()) {
    f.alpha = towards(f.alpha, f.target, FADE_PER_SEC * dt);
    f.flash = Math.max(0, f.flash - FLASH_PER_SEC * dt);
    if (f.target === 0 && f.alpha === 0) scene.files.delete(f.path);
  }
  for (const d of scene.dirs.values()) {
    d.alpha = towards(d.alpha, d.target, FADE_PER_SEC * 0.8 * dt);
    d.heat = Math.max(0, d.heat - HEAT_PER_SEC * dt);
    if (d.target === 0 && d.alpha === 0) scene.dirs.delete(d.path);
  }
  const latest = [...scene.authors.values()].sort((p, q) => q.last - p.last || p.id - q.id);
  const oldest = latest[MAX_AUTHORS - 1]?.last ?? -1;
  for (const a of latest) {
    const busy = isBusy(scene, a) && a.last >= oldest;
    a.alpha = towards(a.alpha, busy ? 1 : 0, (busy ? 2.5 : latest.length > MAX_AUTHORS ? 2.5 : 0.8) * dt);
    if (!busy && a.alpha === 0) scene.authors.delete(a.id);
  }
  for (const b of scene.beams) b.life -= BEAM_PER_SEC * dt;
  scene.beams = scene.beams.filter((b) => b.life > 0);
}

/** Advance everything by dt seconds. */
export function step(scene, dt) {
  const parts = Math.max(1, Math.ceil(dt / MAX_STEP - 1e-9));
  for (let i = 0; i < parts; i++) {
    const h = dt / parts;
    scene.time += h;
    moveDirs(scene, h, true);
    for (const d of scene.dirs.values()) d.spin += (d.seed & 1 ? 0.09 : -0.09) * h;
    moveAuthors(scene, h);
    age(scene, h);
  }
  placeFiles(scene, dt, true);
}

/**
 * Let the tree unfold out of sight and put every animation at rest: after a
 * jump, and all the time with reduced motion.
 * @param {number} [most]  rounds of unfolding; 0 only ends the animations
 */
export function settle(scene, most = 300) {
  for (const f of scene.files.values()) if (f.target === 0) scene.files.delete(f.path);
  for (const d of scene.dirs.values()) {
    if (d.target === 0) scene.dirs.delete(d.path);
    d.alpha = 1;
    d.heat = 0;
    d.r = discRadius(d.files.length);
  }
  // Fewer rounds for huge trees: they would take seconds.
  const rounds = Math.round(Math.min(most, Math.max(40, 60000 / scene.dirs.size)));
  for (let i = 0; i < rounds; i++) moveDirs(scene, MAX_STEP, false);
  for (const d of scene.dirs.values()) d.vx = d.vy = 0;
  for (const f of scene.files.values()) {
    f.alpha = 1;
    f.flash = 0;
  }
  placeFiles(scene, 0, false);
  scene.beams = [];
  for (const a of scene.authors.values()) {
    if (!isBusy(scene, a) || !scene.dirs.has(a.dir.path)) {
      scene.authors.delete(a.id);
      continue;
    }
    const angle = a.id * GOLDEN;
    a.x = a.dir.x + standOff(scene, a) * Math.cos(angle);
    a.y = a.dir.y + standOff(scene, a) * Math.sin(angle);
    a.vx = a.vy = 0;
    a.alpha = 1;
  }
}

/** The star at a world position, or null. */
export function starAt(scene, x, y, reach) {
  let best = null;
  let bestD = reach * reach;
  for (const list of [scene.files, scene.dirs]) {
    for (const n of list.values()) {
      if (n.target === 0) continue;
      const d = (n.x - x) ** 2 + (n.y - y) ** 2;
      if (d < bestD) [best, bestD] = [n, d];
    }
  }
  return best;
}

// ---- camera ----

/**
 * The camera that shows the galaxy and leans towards where things happen.
 * @param {number} right  pixels covered by a panel on the right
 * @param {number} top  pixels covered at the top
 */
export function fitGalaxy(scene, w, h, right = 0, top = 0) {
  const box = { x0: -30, y0: -30, x1: 30, y1: 30 };
  const include = (x, y, r) => {
    box.x0 = Math.min(box.x0, x - r);
    box.y0 = Math.min(box.y0, y - r);
    box.x1 = Math.max(box.x1, x + r);
    box.y1 = Math.max(box.y1, y + r);
  };
  let heat = 0;
  let hx = 0;
  let hy = 0;
  for (const d of scene.dirs.values()) {
    if (d.target === 0) continue;
    include(d.x, d.y, d.r);
    heat += d.heat;
    hx += d.heat * d.x;
    hy += d.heat * d.y;
  }
  // An author counts for as much as they are there, or the picture would jump.
  for (const a of scene.authors.values()) include(a.x * a.alpha, a.y * a.alpha, 0);
  const space = Math.max(w * 0.5, w - right);
  const tall = Math.max(h * 0.5, h - top);
  const margin = Math.min(70, Math.min(space, tall) * 0.12);
  const fit = Math.min((space - 2 * margin) / (box.x1 - box.x0), (tall - 2 * margin) / (box.y1 - box.y0));
  let x = (box.x0 + box.x1) / 2;
  let y = (box.y0 + box.y1) / 2;
  const pull = Math.min(1, heat);
  let scale = Math.max(0.01, Math.min(3.2, fit));
  if (heat > 0) {
    x += (hx / heat - x) * 0.2 * pull;
    y += (hy / heat - y) * 0.2 * pull;
    scale *= 1 + 0.08 * pull;
  }
  return { x: x + right / 2 / scale, y: y - top / 2 / scale, scale };
}
